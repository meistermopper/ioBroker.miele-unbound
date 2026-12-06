import type { MieleDeviceApi } from './api.js';
import {
	calculateClockDeviation,
	checkClockAdjustment,
	createClockPayload,
	getTimeZone,
} from './clock.js';
import { MieleTimeServer } from './timeserver.js';
import type { AdapterConfig, MieleTimeSyncResponse } from './types.js';
import {
	registerUsedResource,
	type UsedResourceAdapter,
} from './usedResources.js';

/** Upper bound of per-client time server channels to avoid unbounded object creation */
export const MAX_TIME_SERVER_CLIENTS = 50;

export interface TimeHostDevice {
	ip: string;
	api?: MieleDeviceApi;
	route?: string;
	serial?: string;
}

export interface TimeHostAdapter {
	cfg: AdapterConfig;
	isUnloading: () => boolean;
	log: ioBroker.Logger;
	getDevices: () => Iterable<[string, TimeHostDevice]>;
	sanitizeId: (id: string) => string;
	getObjectAsync: (id: string) => Promise<ioBroker.Object | null | undefined>;
	setObjectNotExistsAsync: (
		id: string,
		obj: ioBroker.SettableObject,
	) => Promise<unknown>;
	getStateAsync: (id: string) => Promise<ioBroker.State | null | undefined>;
	setStateAsync: (
		id: string,
		state: ioBroker.SettableState | ioBroker.StateValue,
	) => Promise<unknown>;
	usedResourceAdapter: UsedResourceAdapter;
}

/**
 * Coordinates the optional local Miele HTTP time server (/V2/NTP/)
 * and periodic appliance wall-clock synchronization (Settings/TimeSync).
 */
export class MieleTimeHost {
	private timeServer?: MieleTimeServer;
	private requests = 0;
	private clients = new Map<string, { count: number }>();
	private chain: Promise<void> = Promise.resolve();
	private clockInitializedDevices = new Set<string>();

	public async startTimeServer(host: TimeHostAdapter): Promise<void> {
		const cfg = host.cfg;
		if (!cfg.timeServer) {
			const obj = await host.getObjectAsync('info.timeServer.running');
			if (obj) {
				await host.setStateAsync('info.timeServer.running', {
					val: false,
					ack: true,
				});
			}
			return;
		}

		const lang = cfg.language || 'de';
		await host.setObjectNotExistsAsync('info.timeServer', {
			type: 'channel',
			common: {
				name: lang === 'de' ? 'Miele-Zeitdienst' : 'Miele time server',
			},
			native: {},
		});
		await host.setObjectNotExistsAsync('info.timeServer.clients', {
			type: 'channel',
			common: {
				name: lang === 'de' ? 'Abrufer' : 'Requesting devices',
			},
			native: {},
		});

		const states: [string, string, ioBroker.CommonType, string, unknown][] =
			[
				[
					'running',
					lang === 'de' ? 'Zeitdienst läuft' : 'Time server running',
					'boolean',
					'indicator',
					false,
				],
				[
					'requests',
					lang === 'de'
						? 'Zeitabfragen gesamt'
						: 'Time requests (total)',
					'number',
					'value',
					0,
				],
				[
					'lastRequest',
					lang === 'de' ? 'Letzte Zeitabfrage' : 'Last time request',
					'number',
					'date',
					0,
				],
				[
					'lastClient',
					lang === 'de'
						? 'Letzter Abrufer (IP)'
						: 'Last requesting device (IP)',
					'string',
					'text',
					'',
				],
			];

		for (const [id, name, type, role, def] of states) {
			await host.setObjectNotExistsAsync(`info.timeServer.${id}`, {
				type: 'state',
				common: { name, type, role, read: true, write: false, def },
				native: {},
			});
		}

		const previousRequests = await host.getStateAsync(
			'info.timeServer.requests',
		);
		this.requests =
			previousRequests && typeof previousRequests.val === 'number'
				? previousRequests.val
				: 0;
		this.clients.clear();

		const port = Math.round(Number(cfg.timeServerPort)) || 8780;
		const bind = (cfg.timeServerBind || '').trim();

		this.timeServer = new MieleTimeServer({
			port,
			bind,
			log: host.log,
			onHit: (ip, timestamp) => {
				this.chain = this.chain
					.then(() => this.recordTimeRequest(host, ip, timestamp))
					.catch((err) =>
						host.log.warn(
							`Time server: could not update states: ${(err as Error).message}`,
						),
					);
			},
		});

		try {
			await this.timeServer.start();
			host.log.info(
				`Miele time server listening on ${bind || '*'}:${port}`,
			);
			registerUsedResource(
				host.usedResourceAdapter,
				'tcpPort',
				bind ? { port, bind } : { port },
			).catch(() => {});
			await host.setStateAsync('info.timeServer.running', {
				val: true,
				ack: true,
			});
		} catch (e) {
			this.timeServer = undefined;
			const err = e as { code?: string; message: string };
			const hint =
				err.code === 'EACCES'
					? ' - ports below 1024 require elevated privileges; use port >= 1024 and redirect 80 to it'
					: err.code === 'EADDRINUSE'
						? ' - the port is already in use'
						: '';
			host.log.error(
				`Miele time server could not start on ${bind || '*'}:${port}: ${err.message}${hint}`,
			);
			await host.setStateAsync('info.timeServer.running', {
				val: false,
				ack: true,
			});
		}
	}

	public async stop(host: TimeHostAdapter): Promise<void> {
		if (!this.timeServer) {
			return;
		}
		await this.timeServer.stop();
		this.timeServer = undefined;
		await host.setStateAsync('info.timeServer.running', {
			val: false,
			ack: true,
		});
	}

	private async recordTimeRequest(
		host: TimeHostAdapter,
		ip: string,
		timestamp: number,
	): Promise<void> {
		if (host.isUnloading()) {
			return;
		}
		this.requests++;
		await Promise.all([
			host.setStateAsync('info.timeServer.requests', {
				val: this.requests,
				ack: true,
			}),
			host.setStateAsync('info.timeServer.lastRequest', {
				val: timestamp,
				ack: true,
			}),
			host.setStateAsync('info.timeServer.lastClient', {
				val: ip,
				ack: true,
			}),
		]);

		const sanitizedIp = host.sanitizeId(ip.replace(/[.:]/g, '_'));
		const clientChannel = `info.timeServer.clients.${sanitizedIp}`;
		let client = this.clients.get(clientChannel);

		if (!client && this.clients.size >= MAX_TIME_SERVER_CLIENTS) {
			return;
		}

		if (!client) {
			const lang = host.cfg.language || 'de';
			await host.setObjectNotExistsAsync(clientChannel, {
				type: 'channel',
				common: { name: ip },
				native: {},
			});
			await Promise.all([
				host.setObjectNotExistsAsync(`${clientChannel}.requests`, {
					type: 'state',
					common: {
						name: lang === 'de' ? 'Zeitabfragen' : 'Time requests',
						type: 'number',
						role: 'value',
						read: true,
						write: false,
						def: 0,
					},
					native: {},
				}),
				host.setObjectNotExistsAsync(`${clientChannel}.lastRequest`, {
					type: 'state',
					common: {
						name:
							lang === 'de'
								? 'Letzte Zeitabfrage'
								: 'Last time request',
						type: 'number',
						role: 'date',
						read: true,
						write: false,
						def: 0,
					},
					native: {},
				}),
			]);

			const existingState = await host.getStateAsync(
				`${clientChannel}.requests`,
			);
			client = {
				count:
					existingState && typeof existingState.val === 'number'
						? existingState.val
						: 0,
			};
			this.clients.set(clientChannel, client);
		}

		client.count++;
		await Promise.all([
			host.setStateAsync(`${clientChannel}.requests`, {
				val: client.count,
				ack: true,
			}),
			host.setStateAsync(`${clientChannel}.lastRequest`, {
				val: timestamp,
				ack: true,
			}),
		]);
	}

	public async checkDeviceClocks(host: TimeHostAdapter): Promise<void> {
		const zone = getTimeZone();
		for (const [ip, dev] of host.getDevices()) {
			if (host.isUnloading()) {
				return;
			}
			if (!dev.api || !dev.route || !dev.serial) {
				continue;
			}

			const resource = `Devices/${dev.route}/Settings/TimeSync/`;
			let ts: MieleTimeSyncResponse | null = null;
			try {
				ts = await dev.api.get<MieleTimeSyncResponse>(resource);
			} catch (e) {
				host.log.debug(
					`Device clock ${dev.serial} (${ip}): TimeSync not readable (${(e as Error).message})`,
				);
				continue;
			}

			const { deviationS, shouldAdjust } = checkClockAdjustment(
				ts,
				Date.now(),
				zone,
			);

			if (deviationS === null) {
				host.log.debug(
					`Device clock ${dev.serial} (${ip}): TimeSync without usable DateTime`,
				);
				continue;
			}

			await this.initDeviceClockStates(host, dev.serial);
			await host.setStateAsync(
				`${dev.serial}.info.timeSync.lastDeviation`,
				{
					val: deviationS,
					ack: true,
				},
			);

			if (!shouldAdjust) {
				host.log.debug(
					`Device clock ${dev.serial} (${ip}): deviation ${deviationS} s, within limit`,
				);
				continue;
			}

			const payload = createClockPayload(Date.now(), zone);
			let status = 0;
			try {
				status = await dev.api.put(resource, payload);
			} catch (e) {
				host.log.warn(
					`Device clock ${dev.serial} (${ip}): setting clock failed (${(e as Error).message})`,
				);
				continue;
			}

			if (status < 200 || status >= 300) {
				host.log.warn(
					`Device clock ${dev.serial} (${ip}): setting clock failed (HTTP ${status})`,
				);
				continue;
			}

			let deviationAfter: number | null = null;
			try {
				const refreshed =
					await dev.api.get<MieleTimeSyncResponse>(resource);
				deviationAfter = calculateClockDeviation(
					refreshed,
					Date.now(),
					zone,
				);
			} catch {
				// Non-critical verification read
			}

			const oldDt = ts?.DateTime;
			const pad2 = (n: number) => String(n).padStart(2, '0');
			const beforeStr = oldDt
				? `${pad2(oldDt[3])}:${pad2(oldDt[4])}:${pad2(oldDt[5])}`
				: 'unknown';
			const sign = deviationS > 0 ? '+' : '';
			const afterStr =
				deviationAfter === null
					? ''
					: ` - deviation now ${deviationAfter} s`;

			host.log.info(
				`Device clock ${dev.serial} (${ip}): was ${beforeStr} (${sign}${deviationS} s against local time ${zone}), set to local time${afterStr}`,
			);
			await host.setStateAsync(`${dev.serial}.info.timeSync.lastSet`, {
				val: Date.now(),
				ack: true,
			});
		}
	}

	private async initDeviceClockStates(
		host: TimeHostAdapter,
		serial: string,
	): Promise<void> {
		if (this.clockInitializedDevices.has(serial)) {
			return;
		}
		const lang = host.cfg.language || 'de';
		await host.setObjectNotExistsAsync(`${serial}.info.timeSync`, {
			type: 'folder',
			common: {
				name: lang === 'de' ? 'Geräteuhr' : 'Appliance clock',
			},
			native: {},
		});
		await Promise.all([
			host.setObjectNotExistsAsync(`${serial}.info.timeSync.lastSet`, {
				type: 'state',
				common: {
					name:
						lang === 'de'
							? 'Uhr zuletzt gestellt'
							: 'Clock last set',
					type: 'number',
					role: 'date',
					read: true,
					write: false,
					def: 0,
				},
				native: {},
			}),
			host.setObjectNotExistsAsync(
				`${serial}.info.timeSync.lastDeviation`,
				{
					type: 'state',
					common: {
						name:
							lang === 'de'
								? 'Abweichung von der Ortszeit'
								: 'Deviation from local time',
						type: 'number',
						role: 'value',
						unit: 's',
						read: true,
						write: false,
						def: 0,
					},
					native: {},
				},
			),
		]);
		this.clockInitializedDevices.add(serial);
	}
}
