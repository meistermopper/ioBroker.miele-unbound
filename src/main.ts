import * as utils from '@iobroker/adapter-core';
import { handleAdminMessage } from './lib/adminMessages.js';
import { MieleDeviceApi } from './lib/api.js';
import type { OAuthChallenge } from './lib/cloud.js';
import { MieleCrypto } from './lib/crypto.js';
import {
	deriveLocalControl,
	formatCommandError,
	formatStateDiagnostic,
	parseRemoteEnable,
	redactSerials,
	sanitizeModelName,
	sanitizeRemainingTime,
	shortSerial,
	tempToCelsius,
	timeToHHMM,
	timeToMinutes,
} from './lib/definitions.js';
import {
	angebot,
	angebotLeeren,
	artKann,
	fortschritt,
	KANN_ID,
	kannProgrammWaehlen,
	MieleDeviceManager,
} from './lib/devicemanager.js';
import { MieleDiscovery } from './lib/discovery.js';
import {
	type LifetimeCounterSnapshot,
	MieleEco,
	protokollZeileKontext,
	verbrauchAusZaehlern,
} from './lib/eco.js';
import { isUnknownPhase } from './lib/enums.js';
import { type PowerSwitchResult, schalten } from './lib/power.js';
import { CAN_DESC, DeviceProfiles } from './lib/profiles.js';
import { type ProgramSelectResult, programmWaehlen } from './lib/program.js';
import { MielePushListener } from './lib/push.js';
import {
	adjustEstimatedProgress,
	minutesToTuple,
	type RemainingEstimateMemory,
	stepRemainingEstimate,
} from './lib/restzeit.js';
import {
	getDeviceIntervalMs,
	getNextWakeDelayMs,
	isDeviceActive,
	isDeviceDue,
	type SchedulableDevice,
} from './lib/scheduler.js';
import { MieleTimeHost, type TimeHostAdapter } from './lib/timeHost.js';
import type {
	AdapterConfig,
	MieleIdentResponse,
	MieleStateResponse,
	StateDefinition,
} from './lib/types.js';
import type { UsedResourceAdapter } from './lib/usedResources.js';
import {
	datenpunktText,
	normalizeSprache,
	type SupportedLanguage,
	werteTabelle,
} from './lib/werte.js';

interface ManagedDevice extends SchedulableDevice {
	nextPoll?: number;
	ip: string;
	name?: string;
	serial?: string;
	deviceType?: number;
	protocolVersion?: number;
	model?: string;
	route?: string;
	api?: MieleDeviceApi;
	active: boolean;
	connected: boolean;
	lastSeen: number;
	knownProfile: boolean;
	disconnectedSince?: number;
	lastStateTs?: number;
	contextRejections?: number;
	lastContextQueryTs?: number;
	contextCounters?: LifetimeCounterSnapshot;
	contextStartCounters?: LifetimeCounterSnapshot;
	cycleRunning?: boolean;
	onSinceTs?: number | null;
	lastRawStateDiag?: string;
	lastStatus?: number;
	remainingEstimate?: RemainingEstimateMemory | null;
	stateChain?: Promise<void>;
}

const CONTROL_OPCODES: Record<string, number> = {
	start: 0x01,
	stop: 0x37,
	pause: 0x03,
	powerOn: 0x10,
	powerOff: 0x13,
	lightOn: 0x0d,
	lightOff: 0x0e,
};

export class MieleUnbound extends utils.Adapter {
	private pollTimer?: ioBroker.Timeout;
	private mc?: MieleCrypto;
	private devices: Map<string, ManagedDevice> = new Map(); // key = IP address
	private serialToIp: Map<string, string> = new Map();
	private currentChallenge?: OAuthChallenge;
	private isDiscovering = false;
	private isUnloading = false;
	private isPolling = false;
	private pollRequestedDelay?: number;
	private pushListener?: MielePushListener;
	private lastSubnetScan = 0;
	private scanPauseMs = 30 * 60 * 1000;
	private readonly timeHost = new MieleTimeHost();
	private clockTimer?: ioBroker.Timeout;
	private unknownPhasesLogged: Set<string> = new Set();
	private isSubnetScanning = false;
	private readonly abortController = new AbortController();

	private get cfg(): AdapterConfig {
		return this.config as unknown as AdapterConfig;
	}

	public constructor(options: Partial<utils.AdapterOptions> = {}) {
		super({
			...options,
			name: 'miele-unbound',
		});

		new MieleDeviceManager(this);

		this.on('ready', () => {
			this.onReady().catch((err) =>
				this.log.error(
					`Adapter initialization failed: ${(err as Error).message}`,
				),
			);
		});
		this.on('stateChange', (id, state) => {
			this.onStateChange(id, state).catch((err) =>
				this.log.error(
					`State change handler error for ${id}: ${(err as Error).message}`,
				),
			);
		});
		this.on('message', this.onMessage.bind(this));
		this.on('unload', this.onUnload.bind(this));
	}

	private protectLog(): void {
		const log = this.log as ioBroker.Logger & {
			_serialsProtected?: boolean;
		};
		if (!log || log._serialsProtected) {
			return;
		}
		for (const level of ['info', 'warn', 'error'] as const) {
			const orig = log[level].bind(log);
			log[level] = (msg: string) =>
				orig(
					typeof msg === 'string'
						? redactSerials(msg, this.serialToIp.keys())
						: msg,
				);
		}
		log._serialsProtected = true;
	}

	private reportUnknownPhase(
		serial: string,
		dev: ManagedDevice,
		devType: number,
		phase: unknown,
	): void {
		if (!isUnknownPhase(devType, phase)) {
			return;
		}
		const key = `${serial}|${phase}`;
		if (this.unknownPhasesLogged.has(key)) {
			return;
		}
		this.unknownPhasesLogged.add(key);
		const safeModel = sanitizeModelName(dev.model) || 'appliance';
		this.log.info(
			`${safeModel} ${shortSerial(serial)}: programme phase ${phase} is not in any known Miele phase table (deviceType ${devType})`,
		);
	}

	private async onReady(): Promise<void> {
		this.isUnloading = false;
		this.protectLog();

		// Ensure instance info objects exist
		await this.setObjectNotExistsAsync('info', {
			type: 'channel',
			common: { name: 'Information' },
			native: {},
		});
		await this.setObjectNotExistsAsync('info.connection', {
			type: 'state',
			common: {
				role: 'indicator.connected',
				name: 'Adapter is connected to at least one appliance',
				type: 'boolean',
				read: true,
				write: false,
				def: false,
			},
			native: {},
		});
		await this.setObjectNotExistsAsync('info.discoveredDevices', {
			type: 'state',
			common: {
				role: 'json',
				name: 'Discovered devices via mDNS',
				type: 'string',
				read: true,
				write: false,
				def: '[]',
			},
			native: {},
		});

		await this.setStateAsync('info.connection', { val: false, ack: true });

		const cfg = this.cfg;
		const effectiveGroupId = (
			cfg.groupId ||
			cfg.manualGroupId ||
			''
		).trim();
		const effectiveGroupKey = (
			cfg.groupKey ||
			cfg.manualGroupKey ||
			''
		).trim();

		if (!effectiveGroupId || !effectiveGroupKey) {
			this.log.warn(
				'No GroupID / GroupKey configured. Please perform pairing or enter credentials in adapter settings.',
			);
			await this.markUnreachableDevices();
			return;
		}

		try {
			this.mc = new MieleCrypto(effectiveGroupId, effectiveGroupKey);
		} catch (err) {
			this.log.error(
				`Failed to initialize Miele crypto engine: ${(err as Error).message}`,
			);
			await this.markUnreachableDevices();
			return;
		}

		// Register configured manual devices
		if (Array.isArray(cfg.manualDevices)) {
			for (const dev of cfg.manualDevices) {
				if (dev.enabled !== false && dev.ip?.trim()) {
					this.registerDevice(dev.ip.trim(), dev.name);
				}
			}
		}

		await this.markUnreachableDevices();

		// Option B: Automatically disable autoDiscovery when manual device IPs are configured
		const hasManualDevices =
			Array.isArray(cfg.manualDevices) &&
			cfg.manualDevices.some(
				(dev) => dev.ip?.trim() && dev.enabled !== false,
			);

		if (hasManualDevices && cfg.autoDiscovery) {
			this.log.info(
				'Manual device IP(s) configured: automatically disabling mDNS auto-discovery.',
			);
			cfg.autoDiscovery = false;
			try {
				await this.updateConfig({ autoDiscovery: false });
			} catch (err) {
				this.log.debug(
					`Failed to update autoDiscovery setting in config: ${(err as Error).message}`,
				);
			}
		}

		this.log.info(
			`Adapter ready. Registered ${this.devices.size} device(s). Auto-discovery: ${cfg.autoDiscovery ? 'enabled' : 'disabled'}.`,
		);

		if (this.devices.size === 0 && !cfg.autoDiscovery) {
			this.log.warn(
				'No devices registered and auto-discovery is disabled. Please add devices under "Manual Devices" in adapter settings.',
			);
		}

		// Start mDNS discovery if enabled
		if (cfg.autoDiscovery) {
			this.triggerDiscovery();
		}

		// Start optional Miele time server
		await this.startTimeServer();

		// Start optional appliance clock synchronizer
		if (cfg.keepDeviceClock) {
			// First check shortly after start, once appliances have been identified
			this.scheduleClockCheck(2 * 60 * 1000);
		}

		// Subscribe first so commands set during cleanup are not lost,
		// then discard unacknowledged commands left over from before restart
		this.subscribeStates('*.control.*');
		await this.cleanupPendingCommands();

		// Start SuperVision push listener if enabled
		if (cfg.enablePush) {
			this.startPushListener();
		}

		// Start polling loop
		this.scheduleNextPoll(1000);
	}

	private async checkSubnetFallback(): Promise<void> {
		const unreachable = Array.from(this.devices.values()).filter(
			(d) => !d.connected && d.ip,
		);
		if (unreachable.length === 0) {
			this.scanPauseMs = 30 * 60 * 1000;
			return;
		}

		const now = Date.now();
		if (now - this.lastSubnetScan < this.scanPauseMs) {
			return;
		}
		this.lastSubnetScan = now;

		// Verify if candidates are indeed unreachable via quick probe
		const unreachableIps = unreachable.map((d) => d.ip);
		const responsive = await Promise.all(
			unreachableIps.map((ip) => MieleDiscovery.isMieleDevice(ip, 1200)),
		);
		const missingIps = unreachableIps.filter((_, idx) => !responsive[idx]);

		if (missingIps.length === 0) {
			return;
		}

		const templates = MieleDiscovery.getSubnetTemplates(missingIps);
		this.log.info(
			`Subnet fallback: ${missingIps.length} device(s) not responding (${missingIps.join(', ')}) - scanning subnet(s) for changed IP...`,
		);

		let newCount = 0;
		for (const template of templates) {
			try {
				// Skip known appliance IPs to avoid extra connections to busy XKM modules
				const found = await MieleDiscovery.scanSubnet(
					template,
					(msg) => this.log.info(msg),
					{ exclude: Array.from(this.devices.keys()) },
				);
				for (const ip of found) {
					if (!this.devices.has(ip)) {
						this.log.info(`New Miele appliance found at ${ip}`);
						this.registerDevice(ip);
						newCount++;
					}
				}
			} catch (err) {
				this.log.debug(
					`Subnet scan error for ${template}: ${(err as Error).message}`,
				);
			}
		}

		if (newCount > 0) {
			this.scanPauseMs = 30 * 60 * 1000;
			this.scheduleNextPoll(200);
		} else {
			this.scanPauseMs = Math.min(
				4 * 60 * 60 * 1000,
				this.scanPauseMs * 2,
			);
			this.log.info(
				`No new Miele devices found - next subnet search in ${Math.round(this.scanPauseMs / 60000)} min`,
			);
		}
	}

	private triggerDiscovery(): void {
		if (this.isDiscovering || this.isUnloading) {
			return;
		}
		this.isDiscovering = true;
		this.log.info('Starting mDNS auto-discovery for Miele@Home devices...');
		MieleDiscovery.discover(
			4000,
			(msg) => this.log.debug(`[mDNS] ${msg}`),
			{
				setTimeout: (fn, ms) => this.setTimeout(fn, ms),
				clearTimeout: (id) => this.clearTimeout(id as ioBroker.Timeout),
			},
			this.abortController.signal,
		)
			.then(async (discovered) => {
				await this.setStateAsync('info.discoveredDevices', {
					val: JSON.stringify(discovered),
					ack: true,
				});

				let addedNew = false;
				for (const d of discovered) {
					if (!this.devices.has(d.ip)) {
						this.log.info(
							`Auto-discovered Miele device at ${d.ip} (${d.techType || 'unknown'})`,
						);
						this.registerDevice(d.ip, d.techType);
						addedNew = true;
					}
				}
				if (addedNew) {
					this.scheduleNextPoll(200);
				}
			})
			.catch((err) => {
				this.log.warn(`Discovery error: ${(err as Error).message}`);
			})
			.finally(() => {
				this.isDiscovering = false;
			});
	}

	private registerDevice(ip: string, name?: string): void {
		if (this.devices.has(ip)) {
			return;
		}
		if (!this.mc) {
			return;
		}

		this.log.info(
			`Registering Miele device at ${ip}${name ? ` (${name})` : ''}`,
		);

		const api = new MieleDeviceApi(ip, this.mc, {
			timeout: 8000,
			signal: this.abortController.signal,
		});
		this.devices.set(ip, {
			ip,
			name,
			api,
			active: false,
			connected: false,
			lastSeen: 0,
			knownProfile: false,
			nextPoll: 0,
		});
	}

	private scheduleNextPoll(delayMs?: number): void {
		if (this.isUnloading) {
			return;
		}
		// A cycle is currently running: remember the earliest requested delay
		// and reschedule once the running cycle has finished
		if (this.isPolling) {
			if (delayMs !== undefined) {
				this.pollRequestedDelay = Math.min(
					this.pollRequestedDelay ?? delayMs,
					delayMs,
				);
			}
			return;
		}
		if (this.pollTimer) {
			this.clearTimeout(this.pollTimer);
		}

		const cfg = this.cfg;
		const idleMs = (cfg.pollIntervalIdle || 20) * 1000;
		const nextDelay =
			delayMs !== undefined
				? delayMs
				: getNextWakeDelayMs(
						Array.from(this.devices.values()),
						Date.now(),
						idleMs,
					);

		this.pollTimer = this.setTimeout(() => {
			this.pollTimer = undefined;
			this.isPolling = true;
			this.pollAllDevices()
				.catch((err) =>
					this.log.debug(
						`Polling cycle error: ${(err as Error).message}`,
					),
				)
				.finally(() => {
					this.isPolling = false;
					const requested = this.pollRequestedDelay;
					this.pollRequestedDelay = undefined;
					this.scheduleNextPoll(requested);
				});
		}, nextDelay);
	}

	private async pollAllDevices(): Promise<void> {
		if (this.devices.size === 0) {
			const cfg = this.cfg;
			if (cfg.autoDiscovery && !this.isDiscovering) {
				this.triggerDiscovery();
			}
			return;
		}

		const now = Date.now();
		const cfg = this.cfg;
		const activeMs = (cfg.pollIntervalActive || 5) * 1000;
		const idleMs = (cfg.pollIntervalIdle || 20) * 1000;

		let anyConnected = Array.from(this.devices.values()).some(
			(d) => d.connected,
		);

		for (const [ip, dev] of Array.from(this.devices.entries())) {
			if (this.isUnloading) {
				return;
			}
			if (!dev.api || this.devices.get(ip) !== dev) {
				continue;
			}

			// Only poll appliances that are currently due
			if (!isDeviceDue(dev, now)) {
				continue;
			}

			try {
				// Query Ident first if serial / device type is not yet known
				if (!dev.serial || !dev.route || !dev.knownProfile) {
					let routeToTry = dev.route;
					if (!routeToTry) {
						try {
							const devList = await dev.api.getDevices();
							if (devList && typeof devList === 'object') {
								const routes = Object.keys(devList);
								if (routes.length > 0) {
									routeToTry =
										devList[routes[0]].href?.replace(
											/\/$/,
											'',
										) || routes[0];
								}
							}
						} catch (devListErr) {
							this.log.debug(
								`Failed to query /Devices for ${ip}: ${(devListErr as Error).message}`,
							);
						}
					}

					// If still no route discovered, try fallback '0'
					const targetRoute = routeToTry || '0';
					let ident: MieleIdentResponse | null = null;
					try {
						ident = await dev.api.getIdent(targetRoute);
					} catch (identErr) {
						// Reset route on failure so future polls can re-attempt /Devices discovery
						dev.route = undefined;
						throw identErr;
					}

					if (ident) {
						dev.route = targetRoute;
						await this.processIdent(dev, ident);
					}
				}

				if (this.devices.get(ip) !== dev || !dev.route || !dev.serial) {
					continue;
				}

				// Query Live State with a retry for transient XKM socket drops (e.g. ECONNRESET)
				const requestedAt = Date.now();
				let state: MieleStateResponse | null = null;
				let lastErr: Error | null = null;
				for (let attempt = 1; attempt <= 2; attempt++) {
					try {
						state = await dev.api.getState(dev.route);
						if (state) {
							lastErr = null;
							break;
						}
					} catch (e) {
						lastErr = e as Error;
						if (attempt === 1) {
							await this.delay(250);
						}
					}
				}

				if (lastErr || !state) {
					throw lastErr || new Error('Empty state response');
				}

				if (this.devices.get(ip) !== dev) {
					continue;
				}

				const wasConnected = dev.connected;
				dev.connected = true;
				dev.lastSeen = Date.now();
				anyConnected = true;

				if (!wasConnected) {
					const min = dev.disconnectedSince
						? Math.round(
								(Date.now() - dev.disconnectedSince) / 60000,
							)
						: null;
					this.log.info(
						`Connected to Miele appliance at ${ip} (${dev.serial || dev.name || 'Device'}${min !== null && min > 0 ? ` after ${min} min` : ''})`,
					);
					dev.disconnectedSince = undefined;
				}
				try {
					await this.enqueueStateProcessing(dev, state, requestedAt);
				} catch (stateErr) {
					// Appliance is reachable; a state write failure must not mark it as disconnected
					this.log.warn(
						`Failed to update states for ${ip}: ${(stateErr as Error).message}`,
					);
				}
				if (requestedAt >= (dev.lastStateTs ?? 0)) {
					dev.nextPoll =
						Date.now() + getDeviceIntervalMs(dev, activeMs, idleMs);
				}
			} catch (err) {
				if (this.devices.get(ip) !== dev) {
					continue;
				}
				dev.nextPoll = Date.now() + idleMs;
				const wasConnected = dev.connected;
				dev.connected = false;
				if (wasConnected) {
					dev.disconnectedSince = Date.now();
					this.log.info(
						`${dev.serial || ip} (${ip}) not reachable: ${(err as Error).message} - still trying every ${Math.round(idleMs / 1000)} s`,
					);
				} else if (dev.lastSeen === 0 && !dev.disconnectedSince) {
					dev.disconnectedSince = Date.now();
					this.log.info(
						`Could not connect to Miele appliance at ${ip}: ${(err as Error).message} - still trying every ${Math.round(idleMs / 1000)} s`,
					);
				} else {
					this.log.debug(
						`Poll failed for ${ip}: ${(err as Error).message}`,
					);
				}
				if (dev.serial) {
					await Promise.allSettled([
						this.setStateAsync(`${dev.serial}.info.connected`, {
							val: false,
							ack: true,
						}),
						this.setStateAsync(`${dev.serial}.info.unreach`, {
							val: true,
							ack: true,
						}),
						this.updateCapabilities(dev.serial, false),
					]);
				}
			}
		}

		await this.setStateAsync('info.connection', {
			val: anyConnected,
			ack: true,
		});

		// Check subnet fallback if any devices are disconnected.
		// Runs detached so a subnet scan does not delay polling of active appliances.
		if (
			!this.isSubnetScanning &&
			(!anyConnected ||
				Array.from(this.devices.values()).some((d) => !d.connected))
		) {
			this.isSubnetScanning = true;
			this.checkSubnetFallback()
				.catch((err) =>
					this.log.debug(
						`Subnet fallback error: ${(err as Error).message}`,
					),
				)
				.finally(() => {
					this.isSubnetScanning = false;
				});
		}
	}

	private async processIdent(
		dev: ManagedDevice,
		ident: MieleIdentResponse,
	): Promise<void> {
		const rawSerial = ident.DeviceIdentLabel?.FabNumber || '';
		const serial = this.sanitizeId(rawSerial || dev.ip.replace(/\./g, '_'));
		dev.serial = serial;
		this.serialToIp.set(serial, dev.ip);

		// Remove stale entries of the same appliance registered under a previous IP
		// (e.g. after a DHCP change), otherwise they keep flipping info.connected
		for (const [otherIp, other] of Array.from(this.devices.entries())) {
			if (otherIp !== dev.ip && other.serial === serial) {
				this.log.info(
					`Appliance ${serial} moved from ${otherIp} to ${dev.ip} - removing stale entry`,
				);
				other.serial = undefined;
				this.devices.delete(otherIp);
			}
		}

		dev.deviceType = ident.DeviceType || 0;
		dev.protocolVersion = ident.ProtocolVersion;
		dev.model = ident.DeviceIdentLabel?.TechType || '';
		dev.name = dev.model || dev.name;

		const cfg = this.cfg;
		const lang = normalizeSprache(
			cfg.language || 'de',
		) as SupportedLanguage;
		const baseLang: 'de' | 'en' = lang === 'de' ? 'de' : 'en';
		const profile = DeviceProfiles.getProfile(dev.deviceType, lang);

		// Create Device Object
		await this.setObjectNotExistsAsync(serial, {
			type: 'device',
			common: {
				name: `${profile.category[baseLang] || profile.category.de} (${dev.model || serial})`,
				role: 'sensor',
			},
			native: {
				ip: dev.ip,
				deviceType: dev.deviceType,
				serial: rawSerial,
			},
		});

		// Create Channels: info, state, sensors, eco, control
		const channels = ['info', 'state', 'sensors'];
		if (profile.hasEcoFeedback) {
			channels.push('eco');
		}
		if (cfg.allowControl) {
			channels.push('control');
		}

		for (const ch of channels) {
			await this.setObjectNotExistsAsync(`${serial}.${ch}`, {
				type: 'channel',
				common: {
					name: ch.toUpperCase(),
				},
				native: {},
			});
		}

		// Create Info States
		const infoStates: {
			id: string;
			name: string;
			role: string;
			type: ioBroker.CommonType;
			val: string | number | boolean | null;
		}[] = [
			{
				id: 'connected',
				name: 'Reachable / Connected',
				role: 'indicator.reachable',
				type: 'boolean',
				val: true,
			},
			{
				id: 'unreach',
				name: 'Unreachable',
				role: 'indicator.maintenance.unreach',
				type: 'boolean',
				val: false,
			},
			{
				id: 'model',
				name: 'Appliance Model',
				role: 'info.name',
				type: 'string',
				val: dev.model,
			},
			{
				id: 'serial',
				name: 'Serial Number',
				role: 'info.serial',
				type: 'string',
				val: rawSerial,
			},
			{
				id: 'matNumber',
				name: 'Material Number',
				role: 'text',
				type: 'string',
				val: ident.DeviceIdentLabel?.MatNumber || '',
			},
			{
				id: 'deviceType',
				name: 'Device Type',
				role: 'value',
				type: 'number',
				val: dev.deviceType,
			},
			{
				id: 'deviceCategory',
				name: 'Category',
				role: 'text',
				type: 'string',
				val: profile.category[baseLang] || profile.category.de,
			},
			{
				id: 'moduleType',
				name: 'WiFi Module Type',
				role: 'text',
				type: 'string',
				val: ident.XKMIdentLabel?.TechType || '',
			},
			{
				id: 'moduleFirmware',
				name: 'WiFi Module Firmware',
				role: 'info.firmware',
				type: 'string',
				val: ident.XKMIdentLabel?.ReleaseVersion || '',
			},
			{
				id: 'localControl',
				name: 'Local Control (yes/no derived from WiFi module)',
				role: 'text',
				type: 'string',
				val: deriveLocalControl(ident.XKMIdentLabel?.TechType),
			},
			{
				id: 'ip',
				name: 'IP Address',
				role: 'info.ip',
				type: 'string',
				val: dev.ip,
			},
		];

		for (const s of infoStates) {
			await this.setObjectNotExistsAsync(`${serial}.info.${s.id}`, {
				type: 'state',
				common: {
					name: s.name,
					role: s.role,
					type: s.type,
					read: true,
					write: false,
					def: s.val,
				},
				native: {},
			});
			await this.setStateAsync(`${serial}.info.${s.id}`, {
				val: s.val,
				ack: true,
			});
		}

		// Create Profile States
		for (const def of profile.states) {
			await this.ensureStateObject(serial, def);
		}

		// Clean up obsolete duplicate state if previously created
		try {
			await this.delObjectAsync(`${serial}.state.estimatedEndtime`);
		} catch {
			// Ignore if object does not exist
		}

		// Create Control States if allowed
		if (cfg.allowControl) {
			const controlDefs = [
				{ id: 'start', name: 'Start Program', role: 'button.start' },
				{ id: 'stop', name: 'Stop Program', role: 'button.stop' },
				{ id: 'pause', name: 'Pause Program', role: 'button.pause' },
				{ id: 'powerOn', name: 'Switch On', role: 'button' },
				{ id: 'powerOff', name: 'Switch Off', role: 'button' },
				{ id: 'lightOn', name: 'Light On', role: 'button' },
				{ id: 'lightOff', name: 'Light Off', role: 'button' },
			];

			for (const c of controlDefs) {
				await this.setObjectNotExistsAsync(
					`${serial}.control.${c.id}`,
					{
						type: 'state',
						common: {
							name: c.name,
							role: c.role,
							type: 'boolean',
							read: true,
							write: true,
							def: false,
						},
						native: { opcode: CONTROL_OPCODES[c.id] },
					},
				);
				await this.setStateAsync(`${serial}.control.${c.id}`, {
					val: false,
					ack: true,
				});
			}

			const canDefs = [
				{
					id: 'canPowerOn',
					name: {
						en: 'Switching on possible',
						de: 'Einschalten möglich',
					},
					role: 'indicator',
				},
				{
					id: 'canPowerOff',
					name: {
						en: 'Switching off possible',
						de: 'Ausschalten möglich',
					},
					role: 'indicator',
				},
				{
					id: 'canStart',
					name: { en: 'Starting possible', de: 'Starten möglich' },
					role: 'indicator',
				},
				{
					id: 'canPause',
					name: { en: 'Pausing possible', de: 'Pausieren möglich' },
					role: 'indicator',
				},
				{
					id: 'canStop',
					name: { en: 'Stopping possible', de: 'Stoppen möglich' },
					role: 'indicator',
				},
				{
					id: 'canLightOn',
					name: {
						en: 'Switching the light on possible',
						de: 'Licht einschalten möglich',
					},
					role: 'indicator',
				},
				{
					id: 'canLightOff',
					name: {
						en: 'Switching the light off possible',
						de: 'Licht ausschalten möglich',
					},
					role: 'indicator',
				},
				{
					id: 'canSelectProgram',
					name: {
						en: 'Selecting programme possible',
						de: 'Programmwahl möglich',
					},
					role: 'indicator',
				},
			];

			for (const c of canDefs) {
				await this.setObjectNotExistsAsync(
					`${serial}.control.${c.id}`,
					{
						type: 'state',
						common: {
							name: c.name,
							desc: CAN_DESC,
							role: c.role,
							type: 'boolean',
							read: true,
							write: false,
							def: false,
						},
						native: {},
					},
				);
				await this.setStateAsync(`${serial}.control.${c.id}`, {
					val: false,
					ack: true,
				});
			}

			if (artKann('selectProgram', dev.deviceType)) {
				const progTab = werteTabelle('program', lang, dev.deviceType);
				const progStates: Record<number, string> | undefined = progTab
					? Object.fromEntries(
							progTab.options.map((o) => [o.value, o.label]),
						)
					: undefined;
				await this.setObjectNotExistsAsync(
					`${serial}.control.programId`,
					{
						type: 'state',
						common: {
							name: {
								en: 'Select Program (ID)',
								de: 'Programm wählen (ID)',
							},
							role: 'level',
							type: 'number',
							read: true,
							write: true,
							def: 0,
							states: progStates,
						},
						native: {},
					},
				);
				if (
					progStates &&
					typeof this.extendObjectAsync === 'function'
				) {
					await this.extendObjectAsync(
						`${serial}.control.programId`,
						{
							common: { states: progStates },
						},
					).catch(() => {});
				}
			}
		}

		dev.knownProfile = true;
		const safeModel = sanitizeModelName(dev.model) || dev.name || 'unknown';
		this.log.info(
			`Identified Miele appliance at ${dev.ip}: ${safeModel} (Serial: ${serial}, Type: ${dev.deviceType})`,
		);
	}

	private enqueueStateProcessing(
		dev: ManagedDevice,
		state: MieleStateResponse,
		snapshotTs = Date.now(),
	): Promise<void> {
		const run = () => this.processState(dev, state, snapshotTs);
		const next = (dev.stateChain ?? Promise.resolve()).then(run, run);
		dev.stateChain = next.then(
			() => {},
			() => {},
		);
		return next;
	}

	private async processState(
		dev: ManagedDevice,
		state: MieleStateResponse,
		snapshotTs = Date.now(),
	): Promise<void> {
		if (!dev.serial) {
			return;
		}
		// Discard snapshots older than the last processed one (e.g. a poll response
		// requested before a newer push event arrived)
		if (dev.lastStateTs !== undefined && snapshotTs < dev.lastStateTs) {
			this.log.debug(
				`Discarding outdated state snapshot for ${shortSerial(dev.serial)}`,
			);
			return;
		}
		dev.lastStateTs = snapshotTs;
		const sId = dev.serial;
		const rawDiag = formatStateDiagnostic(state);
		if (rawDiag && dev.lastRawStateDiag !== rawDiag) {
			dev.lastRawStateDiag = rawDiag;
			const safeModel = sanitizeModelName(dev.model) || 'appliance';
			this.log.debug(
				`[${safeModel} ...${sId.slice(-4)}] /State ${rawDiag}`,
			);
		}
		const cfg = this.cfg;
		const lang = cfg.language || 'de';
		const devType = dev.deviceType || 1;

		const updates: Promise<unknown>[] = [];
		const set = (subId: string, val: ioBroker.SettableState['val']) => {
			updates.push(
				this.setStateAsync(`${sId}.${subId}`, {
					val,
					ack: true,
				}),
			);
		};

		set('info.connected', true);
		set('info.unreach', false);

		// Operating Status
		const status = state.Status ?? 1;
		if (status === 2) {
			dev.onSinceTs = dev.onSinceTs ?? Date.now();
		} else {
			dev.onSinceTs = null;
		}
		dev.active = isDeviceActive(status, dev.onSinceTs);

		set('state.status', status);
		set(
			'state.statusText',
			datenpunktText('status', lang, devType, status),
		);
		set(
			'state.inUse',
			status === 3 || status === 4 || status === 5 || status === 6,
		);

		// Programs & Phases
		const pType = state.ProgramType ?? 0;
		set('state.programType', pType);
		set(
			'state.programTypeText',
			datenpunktText('programType', lang, devType, pType),
		);

		const pId = state.ProgramID ?? 0;
		set('state.programId', pId);
		set('state.programText', datenpunktText('program', lang, devType, pId));
		if (cfg.allowControl && artKann('selectProgram', devType)) {
			set('control.programId', pId);
		}

		const phase = state.ProgramPhase ?? 0;
		if (state.ProgramPhase !== undefined) {
			this.reportUnknownPhase(sId, dev, devType, state.ProgramPhase);
		}
		set('state.programPhase', phase);
		set(
			'state.programPhaseText',
			datenpunktText('phase', lang, devType, phase),
		);

		// Times (with estimation fallback if appliance freezes RemainingTime)
		const rawRemTime = sanitizeRemainingTime(status, state.RemainingTime);
		const prevStatus = dev.lastStatus;
		dev.lastStatus = status;

		let continuing =
			prevStatus === 5 || prevStatus === 6 || prevStatus === 9;
		let wasEstimated = false;
		let storedElapsed: number | null = null;
		if (dev.remainingEstimate === undefined) {
			try {
				const [sStat, sEst, sElap] = await Promise.all([
					this.getStateAsync(`${sId}.state.status`),
					this.getStateAsync(`${sId}.state.remainingEstimated`),
					this.getStateAsync(`${sId}.state.elapsedMinutes`),
				]);
				const prevDbStatus = Number(sStat?.val);
				continuing =
					prevDbStatus === 5 ||
					prevDbStatus === 6 ||
					prevDbStatus === 9;
				wasEstimated = sEst?.val === true;
				storedElapsed =
					typeof sElap?.val === 'number' ? sElap.val : null;
			} catch {
				// Ignore read errors on initial state lookup
			}
		}

		const est = stepRemainingEstimate(dev.remainingEstimate ?? null, {
			now: snapshotTs,
			status,
			remaining: timeToMinutes(rawRemTime),
			elapsed:
				state.ElapsedTime !== undefined
					? timeToMinutes(state.ElapsedTime)
					: null,
			continuing,
			wasEstimated,
			storedElapsed,
		});
		const prevWasEstimated = dev.remainingEstimate?.estimated === true;
		dev.remainingEstimate = est.memory;
		set('state.remainingEstimated', est.estimated);

		if (est.switched) {
			const safeModel = sanitizeModelName(dev.model) || 'appliance';
			this.log.info(
				`[${safeModel} ...${sId.slice(-4)}] Remaining time stands still at ${timeToHHMM(rawRemTime)} while running - estimating from clock (state.remainingEstimated = true)`,
			);
		} else if (prevWasEstimated && !est.estimated) {
			const safeModel = sanitizeModelName(dev.model) || 'appliance';
			this.log.debug(
				`[${safeModel} ...${sId.slice(-4)}] Remaining time estimate ended (status ${status}, appliance reports ${timeToHHMM(rawRemTime)})`,
			);
		}

		const remTime = est.estimated
			? minutesToTuple(est.remaining ?? 0)
			: rawRemTime;
		const remMin = est.estimated
			? (est.remaining ?? 0)
			: timeToMinutes(remTime) || 0;
		set('state.remainingMinutes', remMin);
		set('state.remainingHHMM', timeToHHMM(remTime));

		const elapMin = est.estimated
			? (est.elapsed ?? 0)
			: timeToMinutes(state.ElapsedTime) || 0;
		set('state.elapsedMinutes', elapMin);

		const progress = adjustEstimatedProgress(
			fortschritt(status, elapMin, remMin),
			est.estimated,
			status,
			remMin,
		);
		set('state.progress', progress);

		const startMin =
			status === 3 || status === 4
				? timeToMinutes(state.StartTime) || 0
				: 0;
		set('state.startInMinutes', startMin);

		if (remMin > 0 || (est.estimated && (status === 5 || status === 6))) {
			const finishTime = Date.now() + (startMin + remMin) * 60000;
			const d = new Date(finishTime);
			const hh = String(d.getHours()).padStart(2, '0');
			const mm = String(d.getMinutes()).padStart(2, '0');
			set('state.estimatedEndTime', finishTime);
			set('state.estimatedEndTimeText', `${hh}:${mm}`);
		} else {
			set('state.estimatedEndTime', 0);
			set('state.estimatedEndTimeText', '');
		}

		// Binary signals
		set('state.door', !!state.SignalDoor);
		set('state.signalInfo', !!state.SignalInfo);
		set('state.signalFailure', !!state.SignalFailure);

		// RemoteEnable
		const remote = parseRemoteEnable(state.RemoteEnable, devType);
		this.log.debug(
			`[${shortSerial(sId)}] RemoteEnable ${JSON.stringify(state.RemoteEnable)} -> fullRemoteControl: ${remote.fullRemoteControl}, smartGrid: ${remote.smartGrid}, mobileStart: ${remote.mobileStart}`,
		);
		if (remote.fullRemoteControl !== undefined) {
			set('state.fullRemoteControl', remote.fullRemoteControl);
		}
		if (remote.smartGrid !== undefined) {
			set('state.smartGrid', remote.smartGrid);
		}
		set('state.mobileStart', remote.mobileStart ?? false);

		// Sensors: Temperatures
		const tempZones = DeviceProfiles.getTemperatureZones(devType);
		if (tempZones > 0 && Array.isArray(state.Temperature)) {
			const t1 = tempToCelsius(state.Temperature[0]);
			if (t1 !== null) {
				set('sensors.temperature', t1);
			}
			if (tempZones >= 2) {
				const t2 = tempToCelsius(state.Temperature[1]);
				if (t2 !== null) {
					set('sensors.temperatureZone2', t2);
				}
			}
			if (tempZones >= 3) {
				const t3 = tempToCelsius(state.Temperature[2]);
				if (t3 !== null) {
					set('sensors.temperatureZone3', t3);
				}
			}
		}

		if (tempZones > 0 && Array.isArray(state.TargetTemperature)) {
			const tt1 = tempToCelsius(state.TargetTemperature[0]);
			if (tt1 !== null) {
				set('sensors.targetTemperature', tt1);
			}
			if (tempZones >= 2) {
				const tt2 = tempToCelsius(state.TargetTemperature[1]);
				if (tt2 !== null) {
					set('sensors.targetTemperatureZone2', tt2);
				}
			}
			if (tempZones >= 3) {
				const tt3 = tempToCelsius(state.TargetTemperature[2]);
				if (tt3 !== null) {
					set('sensors.targetTemperatureZone3', tt3);
				}
			}
		}

		// Appliance-specific sensors
		if (
			(devType === 1 || devType === 24) &&
			state.SpinningSpeed !== undefined
		) {
			set('sensors.spinningSpeed', state.SpinningSpeed);
		}

		if (
			(devType === 2 || devType === 24) &&
			state.DryingStep !== undefined
		) {
			set('sensors.dryingStep', state.DryingStep);
			set(
				'sensors.dryingStepText',
				datenpunktText('dryingStep', lang, devType, state.DryingStep),
			);
		}

		if (devType === 23 && state.BatteryLevel !== undefined) {
			set('sensors.batteryLevel', state.BatteryLevel);
		}

		if (devType === 18 && state.VentilationStep !== undefined) {
			set('sensors.ventilationStep', state.VentilationStep);
		}

		if (artKann('lightOn', devType) && state.Light !== undefined) {
			set(
				'sensors.light',
				state.Light === 1 || (state.Light as unknown) === true,
			);
		}

		// EcoFeedback (Targeted query on Leaf 2/6195 for washing machines during active cycle or on completion)
		if (cfg.ecoFeedback && (devType === 1 || devType === 24) && dev.api) {
			if (dev.active || status === 7) {
				try {
					const res = await dev.api.readDop2(
						dev.route || '0',
						2,
						6195,
						0,
						0,
						3000,
					);
					if (res.status === 200 && res.body && res.body.length > 8) {
						const eco = MieleEco.parseLeaf2_6195(res.body);
						if (eco.energyKWh !== undefined) {
							set('eco.energy', eco.energyKWh);
						}
						if (eco.energyWh !== undefined) {
							set('eco.energyWh', eco.energyWh);
						}
						if (eco.waterLiters !== undefined) {
							set('eco.water', eco.waterLiters);
						}
						if (eco.waterImpulses !== undefined) {
							set('eco.waterImpulses', eco.waterImpulses);
						}
						if (eco.heatingEnergyWh !== undefined) {
							set('eco.heatingEnergyWh', eco.heatingEnergyWh);
						}
						if (eco.heatingDurationSec !== undefined) {
							set(
								'eco.heatingDurationSec',
								eco.heatingDurationSec,
							);
						}
						if (eco.driveEnergyWh !== undefined) {
							set('eco.driveEnergyWh', eco.driveEnergyWh);
						}
					}
				} catch (ecoErr) {
					this.log.debug(
						`EcoFeedback read failed for ${dev.ip}: ${(ecoErr as Error).message}`,
					);
				}
			}
		}

		// Device Context 2/1585 (GLOBAL_DeviceContext) – queried independently of 2/6195
		if (cfg.ecoFeedback && dev.api) {
			await this.pollDeviceContext(dev, status);
		}

		await Promise.all(updates);

		if (cfg.allowControl) {
			await this.updateCapabilities(sId, true);
		}
	}

	/**
	 * Resets info.connected and control.can* states to false on adapter startup
	 * for existing device objects that are not currently connected.
	 */
	private async markUnreachableDevices(): Promise<void> {
		let geraete: ioBroker.DeviceObject[] | undefined;
		try {
			geraete = await this.getDevicesAsync();
		} catch (e) {
			this.log.debug(`Device list not readable: ${(e as Error).message}`);
			return;
		}
		for (const g of geraete || []) {
			const deviceId = String(g._id).slice(this.namespace.length + 1);
			if (!deviceId || deviceId.includes('.')) {
				continue;
			}
			const nativeIp =
				typeof g.native?.ip === 'string' ? g.native.ip : '';
			const dev = nativeIp ? this.devices.get(nativeIp) : undefined;
			if (dev && !dev.serial) {
				dev.serial = deviceId;
				this.serialToIp.set(deviceId, nativeIp);
				if (typeof g.native?.deviceType === 'number') {
					dev.deviceType = g.native.deviceType;
				}
			}
			if (dev?.connected) {
				continue;
			}
			if (await this.getObjectAsync(`${deviceId}.info.connected`)) {
				await this.setStateChangedAsync(`${deviceId}.info.connected`, {
					val: false,
					ack: true,
				});
			}
			if (await this.getObjectAsync(`${deviceId}.info`)) {
				await this.setObjectNotExistsAsync(`${deviceId}.info.unreach`, {
					type: 'state',
					common: {
						name: 'Unreachable',
						role: 'indicator.maintenance.unreach',
						type: 'boolean',
						read: true,
						write: false,
						def: true,
					},
					native: {},
				});
				await this.setStateChangedAsync(`${deviceId}.info.unreach`, {
					val: true,
					ack: true,
				});
			}
			await angebotLeeren(this, deviceId);
		}
	}

	private async updateCapabilities(
		serial: string,
		connected?: boolean,
	): Promise<void> {
		if (!this.cfg.allowControl) {
			return;
		}
		const dev = Array.from(this.devices.values()).find(
			(d) => d.serial === serial,
		);
		const readVal = async (sub: string): Promise<unknown> => {
			const st = await this.getStateAsync(`${serial}.${sub}`);
			return st?.val;
		};
		const [
			rawDeviceType,
			statusVal,
			rawMobileStart,
			rawConnected,
			rawStateLight,
			rawSensorLight,
		] = await Promise.all([
			dev && dev.deviceType !== undefined
				? Promise.resolve(dev.deviceType)
				: readVal('info.deviceType'),
			readVal('state.status'),
			readVal('state.mobileStart'),
			connected !== undefined
				? Promise.resolve(connected)
				: readVal('info.connected'),
			readVal('state.light'),
			readVal('sensors.light'),
		]);
		const deviceType = Number(rawDeviceType);
		const status =
			statusVal !== null && statusVal !== undefined
				? Number(statusVal)
				: null;
		const mobileStart = Boolean(rawMobileStart);
		const verbunden = Boolean(rawConnected);
		const lichtVal =
			rawStateLight !== null && rawStateLight !== undefined
				? rawStateLight
				: rawSensorLight;
		const licht = typeof lichtVal === 'boolean' ? lichtVal : null;

		const z = {
			deviceType,
			status,
			mobileStart,
			verbunden,
			licht,
		};
		const activeOffers = angebot(z);

		const capabilityUpdates: Array<[string, boolean]> = [
			...Object.entries(KANN_ID).map(
				([befehl, kannState]): [string, boolean] => [
					kannState,
					activeOffers.includes(befehl),
				],
			),
			['canSelectProgram', kannProgrammWaehlen(z)],
		];

		await Promise.all(
			capabilityUpdates.map(async ([kannState, targetVal]) => {
				const stateId = `${serial}.control.${kannState}`;
				const cur = await this.getStateAsync(stateId);
				if (!cur || cur.val !== targetVal) {
					await this.setStateAsync(stateId, {
						val: targetVal,
						ack: true,
					});
				}
			}),
		);
	}

	private async pollDeviceContext(
		dev: ManagedDevice,
		status: number,
	): Promise<void> {
		if (!dev.serial || !dev.api) {
			return;
		}
		const isCycleRunning = status === 5 || status === 6;
		const justStarted = isCycleRunning && !dev.cycleRunning;
		const justEnded = !isCycleRunning && Boolean(dev.cycleRunning);
		dev.cycleRunning = isCycleRunning;

		if (justStarted) {
			dev.contextRejections = 0;
		}

		const maxRejections = 3;
		if ((dev.contextRejections || 0) >= maxRejections) {
			return;
		}

		const forceQuery = justStarted || justEnded || !dev.lastContextQueryTs;
		if (
			!forceQuery &&
			(!dev.active || Date.now() - (dev.lastContextQueryTs || 0) < 60000)
		) {
			return;
		}
		dev.lastContextQueryTs = Date.now();

		try {
			const res = await dev.api.readDop2(
				dev.route || '0',
				2,
				1585,
				0,
				0,
				3000,
			);
			if (res.status !== 200 || !res.body || res.body.length <= 8) {
				if (res.status === 404 || res.status === 501) {
					dev.contextRejections = (dev.contextRejections || 0) + 1;
				}
				this.log.debug(
					`Context 2/1585 HTTP ${res.status} (${dev.contextRejections || 0}/${maxRejections})`,
				);
				return;
			}
			dev.contextRejections = 0;
			const ctx = MieleEco.parseLeaf2_1585(res.body);
			this.log.debug(
				`Context 2/1585 HTTP 200 - ${protokollZeileKontext(ctx)}`,
			);
			if (!ctx.hatAttribute) {
				return;
			}

			const sId = dev.serial;
			const baseLang: 'de' | 'en' =
				this.cfg.language === 'de' ? 'de' : 'en';
			let ecoChannelEnsured = false;
			const ensureEcoChannel = async (): Promise<void> => {
				if (ecoChannelEnsured) {
					return;
				}
				await this.setObjectNotExistsAsync(`${sId}.eco`, {
					type: 'channel',
					common: { name: 'ECO' },
					native: {},
				});
				ecoChannelEnsured = true;
			};
			const writeDynamicEco = async (
				sub: string,
				name: { en: string; de: string },
				role: string,
				type: 'number' | 'string',
				unit: string | undefined,
				def: number | string,
				val: number | string,
			): Promise<void> => {
				await ensureEcoChannel();
				await this.setObjectNotExistsAsync(`${sId}.eco.${sub}`, {
					type: 'state',
					common: {
						name: name[baseLang] || name.de,
						role,
						type,
						...(unit ? { unit } : {}),
						read: true,
						write: false,
						def,
					},
					native: {},
				});
				await this.setStateAsync(`${sId}.eco.${sub}`, {
					val,
					ack: true,
				});
			};

			if (ctx.energieGesamtWh !== null) {
				await writeDynamicEco(
					'totalEnergyWh',
					{
						en: 'Total energy consumption (lifetime counter)',
						de: 'Gesamtenergieverbrauch (Lebenszähler)',
					},
					'value.power.consumption',
					'number',
					'Wh',
					0,
					ctx.energieGesamtWh,
				);
				await writeDynamicEco(
					'totalEnergyKWh',
					{
						en: 'Total energy consumption (kWh)',
						de: 'Gesamtenergieverbrauch (kWh)',
					},
					'value.power.consumption',
					'number',
					'kWh',
					0,
					Math.round(ctx.energieGesamtWh) / 1000,
				);
			}
			if (ctx.wasserGesamtL !== null) {
				await writeDynamicEco(
					'totalWater',
					{
						en: 'Total water consumption (lifetime counter)',
						de: 'Gesamtwasserverbrauch (Lebenszähler)',
					},
					'value',
					'number',
					'l',
					0,
					ctx.wasserGesamtL,
				);
			}
			if (ctx.energieLetzteWh !== null) {
				await writeDynamicEco(
					'lastEnergyWh',
					{
						en: 'Energy consumption of last programme',
						de: 'Energieverbrauch letztes Programm',
					},
					'value.power.consumption',
					'number',
					'Wh',
					0,
					ctx.energieLetzteWh,
				);
			}
			if (ctx.wasserLetzteL !== null) {
				await writeDynamicEco(
					'lastWater',
					{
						en: 'Water consumption of last programme',
						de: 'Wasserverbrauch letztes Programm',
					},
					'value',
					'number',
					'l',
					0,
					ctx.wasserLetzteL,
				);
			}
			if (ctx.dosierbehaelter !== null) {
				await writeDynamicEco(
					'dosContainersJson',
					{
						en: 'TwinDos / AutoDos containers (JSON)',
						de: 'TwinDos / AutoDos Dosierbehälter (JSON)',
					},
					'json',
					'string',
					undefined,
					'[]',
					JSON.stringify(ctx.dosierbehaelter),
				);
			}

			if (ctx.energieGesamtWh !== null || ctx.wasserGesamtL !== null) {
				const snapshot: LifetimeCounterSnapshot = {
					energieWh: ctx.energieGesamtWh,
					wasserL: ctx.wasserGesamtL,
					zeit: Date.now(),
				};
				dev.contextCounters = snapshot;
				if (
					justStarted ||
					(isCycleRunning && !dev.contextStartCounters)
				) {
					dev.contextStartCounters = snapshot;
				}
				if (justEnded && dev.contextStartCounters) {
					const diff = verbrauchAusZaehlern(
						dev.contextStartCounters,
						snapshot,
					);
					dev.contextStartCounters = undefined;
					const has2_6195 =
						dev.deviceType === 1 || dev.deviceType === 24;
					if (diff && !has2_6195) {
						if (diff.energieWh !== null) {
							await writeDynamicEco(
								'energyWh',
								{
									en: 'EcoFeedback Energy (Wh)',
									de: 'EcoFeedback Energie (Wh)',
								},
								'value',
								'number',
								'Wh',
								0,
								diff.energieWh,
							);
							await writeDynamicEco(
								'energy',
								{
									en: 'EcoFeedback Energy Consumption',
									de: 'EcoFeedback Energieverbrauch',
								},
								'value.power.consumption',
								'number',
								'kWh',
								0,
								Math.round(diff.energieWh) / 1000,
							);
						}
						if (diff.wasserL !== null) {
							await writeDynamicEco(
								'water',
								{
									en: 'EcoFeedback Water Consumption',
									de: 'EcoFeedback Wasserverbrauch',
								},
								'value',
								'number',
								'l',
								0,
								diff.wasserL,
							);
						}
					}
				}
			}
		} catch (err) {
			this.log.debug(
				`Context 2/1585 read failed: ${(err as Error).message}`,
			);
		}
	}

	private async ensureStateObject(
		serial: string,
		def: StateDefinition,
	): Promise<void> {
		const fullId = `${serial}.${def.id}`;
		const cfg = this.cfg;
		const baseLang: 'de' | 'en' = cfg.language === 'de' ? 'de' : 'en';

		await this.setObjectNotExistsAsync(fullId, {
			type: 'state',
			common: {
				name: def.name[baseLang] || def.name.de,
				...(def.desc ? { desc: def.desc } : {}),
				role: def.role,
				type: def.type,
				unit: def.unit,
				read: def.read,
				write: def.write,
				def: def.def,
				states: def.states,
			},
			native: {},
		});
		if (def.states && typeof this.extendObjectAsync === 'function') {
			await this.extendObjectAsync(fullId, {
				common: { states: def.states },
			}).catch(() => {});
		}
	}

	private async completeCommand(
		id: string,
		command: string,
		reason: string,
		q: ioBroker.SettableState['q'],
		logWarn = true,
	): Promise<void> {
		if (logWarn) {
			this.log.warn(`Command '${command}' not executed: ${reason}`);
		}
		try {
			await this.setStateAsync(id, {
				val: false,
				ack: true,
				q,
				c: `not executed: ${reason}`,
			});
		} catch (err) {
			this.log.debug(
				`${id}: could not acknowledge command - ${(err as Error).message}`,
			);
		}
	}

	private async cleanupPendingCommands(): Promise<number> {
		let pending: Record<string, ioBroker.State | null | undefined> = {};
		try {
			pending = (await this.getStatesAsync('*.control.*')) || {};
		} catch (err) {
			this.log.debug(
				`Pending commands not checked: ${(err as Error).message}`,
			);
			return 0;
		}

		let count = 0;
		for (const [id, state] of Object.entries(pending)) {
			if (state?.ack !== false) {
				continue;
			}
			const since = state.ts
				? new Date(state.ts).toISOString().slice(0, 10)
				: 'unknown';
			this.log.info(
				`${id}: unacknowledged command from ${since} discarded, not sent to device`,
			);
			try {
				let resetVal: ioBroker.StateValue = false;
				if (id.endsWith('.control.programId')) {
					const curProg = await this.getStateAsync(
						id.replace(/\.control\.programId$/, '.state.programId'),
					);
					resetVal =
						curProg && typeof curProg.val === 'number'
							? curProg.val
							: 0;
				}
				await this.setStateAsync(id, {
					val: resetVal,
					ack: true,
					q: 0x11,
					c: `not executed: still pending at adapter start (set ${since})`,
				});
				count++;
			} catch (err) {
				this.log.debug(
					`${id}: could not acknowledge - ${(err as Error).message}`,
				);
			}
		}
		return count;
	}

	private async onStateChange(
		id: string,
		state: ioBroker.State | null | undefined,
	): Promise<void> {
		if (!state || state.ack) {
			return;
		}

		const parts = id.split('.');
		// Expected pattern: <adapter>.<instance>.<serial>.control.<command>
		if (parts.length < 5 || parts[3] !== 'control') {
			return;
		}

		const serial = parts[2];
		const command = parts[4];

		if (command === 'programId') {
			const progId = Math.round(Number(state.val));
			if (!Number.isFinite(progId) || progId <= 0) {
				await this.setStateAsync(id, { val: 0, ack: true });
				return;
			}
			const cfg = this.cfg;
			if (!cfg.allowControl) {
				this.log.warn(
					`Command 'programId' not executed: remote control is disabled in adapter settings`,
				);
				await this.setStateAsync(id, {
					val: progId,
					ack: true,
					q: 0x11,
					c: 'not executed: remote control is disabled in adapter settings',
				});
				return;
			}
			const ip = this.serialToIp.get(serial);
			const dev = ip ? this.devices.get(ip) : undefined;
			if (!dev?.api) {
				this.log.warn(
					`Command 'programId' not executed: appliance ${serial} not connected`,
				);
				await this.setStateAsync(id, {
					val: progId,
					ack: true,
					q: 0x42,
					c: `not executed: appliance ${serial} not connected`,
				});
				return;
			}
			await this.executeProgramSelect(id, serial, progId, dev);
			return;
		}

		// If user set false, nothing to execute - acknowledge immediately so it does not stay pending
		if (!state.val) {
			await this.setStateAsync(id, { val: false, ack: true });
			return;
		}

		const cfg = this.cfg;
		if (!cfg.allowControl) {
			await this.completeCommand(
				id,
				command,
				'remote control is disabled in adapter settings',
				0x11,
			);
			return;
		}

		const ip = this.serialToIp.get(serial);
		const dev = ip ? this.devices.get(ip) : undefined;

		if (!dev?.api) {
			await this.completeCommand(
				id,
				command,
				`appliance ${serial} not connected`,
				0x42,
			);
			return;
		}

		if (command === 'powerOn' || command === 'powerOff') {
			await this.executePowerSwitch(id, serial, command, dev);
			return;
		}

		const opcode = CONTROL_OPCODES[command];
		if (opcode === undefined) {
			await this.completeCommand(
				id,
				command,
				`unknown control command '${command}'`,
				0x11,
			);
			return;
		}

		try {
			this.log.info(
				`Sending command ${command} (opcode 0x${opcode.toString(16)}) to ${dev.ip} (${serial})`,
			);
			const status = await dev.api.sendActionStatus(
				dev.route || '0',
				opcode,
			);
			if (status >= 200 && status < 300) {
				await this.setStateAsync(id, { val: false, ack: true });
				// Trigger immediate poll for this appliance after command execution
				dev.nextPoll = 0;
				this.scheduleNextPoll(1000);
			} else {
				await this.completeCommand(
					id,
					command,
					formatCommandError(status, serial),
					0x44,
				);
			}
		} catch (err) {
			await this.completeCommand(
				id,
				command,
				`${serial} - ${(err as Error).message} (remote control might not be supported by firmware)`,
				0x42,
			);
		}
	}

	private async executePowerSwitch(
		id: string,
		serial: string,
		command: 'powerOn' | 'powerOff',
		dev: ManagedDevice,
	): Promise<void> {
		if (!dev.api || !dev.route) {
			await this.completeCommand(
				id,
				command,
				`appliance ${serial} not connected`,
				0x42,
			);
			return;
		}

		const an = command === 'powerOn';
		let result: PowerSwitchResult;
		try {
			result = await schalten(dev.api, dev.route, an, {
				deviceType: dev.deviceType,
				protocolVersion: dev.protocolVersion,
				log: this.log,
				name: dev.name || serial,
				warten: (ms) =>
					new Promise((resolve) => {
						this.setTimeout(resolve, ms);
					}),
			});
		} catch (err) {
			await this.completeCommand(
				id,
				command,
				`${serial} - ${(err as Error).message}`,
				0x42,
			);
			return;
		}

		if (!result.angenommen) {
			await this.completeCommand(
				id,
				command,
				`${serial}: ${result.fehler}`,
				result.status === null ? 0x42 : 0x44,
			);
			return;
		}

		const weg = `via ${result.weg} (HTTP ${result.status})`;
		if (result.wirkung === false) {
			const text = `accepted ${weg}, but status did not change (still ${result.statusNachher})`;
			this.log.warn(`Command '${command}' for ${serial}: ${text}`);
			await this.setStateAsync(id, {
				val: false,
				ack: true,
				q: 0x44,
				c: text,
			});
			return;
		}

		const nachher =
			result.wirkung === true
				? `, status ${result.statusVorher} -> ${result.statusNachher}`
				: '';
		this.log.info(
			`Command '${command}' sent to ${serial} ${weg}${nachher}`,
		);
		await this.setStateAsync(id, {
			val: false,
			ack: true,
			c: `done ${weg}${nachher}`,
		});

		// Trigger immediate poll for this appliance after command execution
		dev.nextPoll = 0;
		this.scheduleNextPoll(1000);
	}

	private async executeProgramSelect(
		id: string,
		serial: string,
		programId: number,
		dev: ManagedDevice,
	): Promise<void> {
		if (!dev.api || !dev.route) {
			this.log.warn(
				`Command 'programId' not executed: appliance ${serial} not connected`,
			);
			await this.setStateAsync(id, {
				val: programId,
				ack: true,
				q: 0x42,
				c: `not executed: appliance ${serial} not connected`,
			});
			return;
		}

		let result: ProgramSelectResult;
		try {
			result = await programmWaehlen(dev.api, dev.route, programId, {
				deviceType: dev.deviceType,
				protocolVersion: dev.protocolVersion,
				log: this.log,
				name: dev.name || serial,
				warten: (ms) =>
					new Promise((resolve) => {
						this.setTimeout(resolve, ms);
					}),
			});
		} catch (err) {
			const msg = `${serial} - ${(err as Error).message}`;
			this.log.warn(`Command 'programId' not executed: ${msg}`);
			await this.setStateAsync(id, {
				val: programId,
				ack: true,
				q: 0x42,
				c: `not executed: ${msg}`,
			});
			return;
		}

		if (!result.angenommen) {
			const msg = `${serial}: ${result.fehler}`;
			this.log.warn(`Command 'programId' not executed: ${msg}`);
			await this.setStateAsync(id, {
				val: result.programVorher ?? programId,
				ack: true,
				q: result.status === null ? 0x42 : 0x44,
				c: `not executed: ${msg}`,
			});
			return;
		}

		const weg = `via ${result.weg} (HTTP ${result.status})`;
		if (result.wirkung === false) {
			const text = `accepted ${weg}, but ProgramID did not change (still ${result.programNachher})`;
			this.log.warn(
				`Command 'programId' (${programId}) for ${serial}: ${text}`,
			);
			await this.setStateAsync(id, {
				val: result.programNachher ?? programId,
				ack: true,
				q: 0x44,
				c: text,
			});
			return;
		}

		const nachher =
			result.wirkung === true
				? `, programId ${result.programVorher} -> ${result.programNachher}`
				: '';
		this.log.info(
			`Command 'programId' (${programId}) sent to ${serial} ${weg}${nachher}`,
		);
		await this.setStateAsync(id, {
			val: programId,
			ack: true,
			c: `done ${weg}${nachher}`,
		});

		dev.nextPoll = 0;
		this.scheduleNextPoll(1000);
	}

	private async onMessage(obj: ioBroker.Message): Promise<void> {
		await handleAdminMessage(
			{
				namespace: this.namespace,
				cfg: this.cfg,
				log: this.log,
				abortSignal: this.abortController.signal,
				setTimeout: (fn, ms) => this.setTimeout(fn, ms),
				clearTimeout: (id) => this.clearTimeout(id as ioBroker.Timeout),
				sendTo: (target, command, message, callback) =>
					this.sendTo(target, command, message, callback),
				updateConfig: (newConfig) => this.updateConfig(newConfig),
				getChallenge: () => this.currentChallenge,
				setChallenge: (challenge) => {
					this.currentChallenge = challenge;
				},
				onCredentialsUpdated: (groupId, groupKey) => {
					if (!this.mc) {
						try {
							this.mc = new MieleCrypto(groupId, groupKey);
						} catch (e) {
							this.log.error(
								`Failed to initialize crypto: ${(e as Error).message}`,
							);
						}
					}
					if (this.devices.size === 0) {
						this.triggerDiscovery();
					}
				},
			},
			obj,
		);
	}

	private sanitizeId(id: string): string {
		return id.replace(/[^A-Za-z0-9-_]/g, '_');
	}

	private startPushListener(): void {
		if (this.pushListener || !this.mc) {
			return;
		}
		const cfg = this.cfg;
		const port = cfg.pushPort || 18082;
		this.pushListener = new MielePushListener({
			port,
			crypto: this.mc,
			log: this.log,
			adapter: this,
			onEvent: async ({ route, state }) => {
				let dev = Array.from(this.devices.values()).find(
					(d) => d.serial === route,
				);
				if (!dev) {
					const ip = this.serialToIp.get(route);
					if (ip) {
						dev = this.devices.get(ip);
					}
				}
				if (dev) {
					this.log.debug(
						`Push update received for device ${shortSerial(route)}`,
					);
					await this.enqueueStateProcessing(
						dev,
						state as MieleStateResponse,
					);
					const activeMs = (cfg.pollIntervalActive || 5) * 1000;
					const idleMs = (cfg.pollIntervalIdle || 20) * 1000;
					dev.nextPoll =
						Date.now() + getDeviceIntervalMs(dev, activeMs, idleMs);
					this.scheduleNextPoll();
				} else {
					this.log.debug(
						`Push update received for unknown device ${shortSerial(route)}, triggering discovery`,
					);
					if (cfg.autoDiscovery) {
						this.triggerDiscovery();
					}
				}
			},
		});
		this.pushListener.start();
	}

	private getTimeHostAdapter(): TimeHostAdapter {
		return {
			cfg: this.cfg,
			isUnloading: () => this.isUnloading,
			log: this.log,
			getDevices: () => this.devices.entries(),
			sanitizeId: (id: string) => this.sanitizeId(id),
			getObjectAsync: (id: string) => this.getObjectAsync(id),
			setObjectNotExistsAsync: (
				id: string,
				obj: ioBroker.SettableObject,
			) => this.setObjectNotExistsAsync(id, obj),
			getStateAsync: (id: string) => this.getStateAsync(id),
			setStateAsync: (
				id: string,
				state: ioBroker.SettableState | ioBroker.StateValue,
			) => this.setStateAsync(id, state),
			usedResourceAdapter: this as unknown as UsedResourceAdapter,
		};
	}

	/**
	 * Starts the built-in Miele time server if configured.
	 */
	private async startTimeServer(): Promise<void> {
		await this.timeHost.startTimeServer(this.getTimeHostAdapter());
	}

	/**
	 * Schedules the next clock synchronization check (hourly by default).
	 *
	 * @param delayMs Delay until the next check in milliseconds
	 */
	private scheduleClockCheck(delayMs = 60 * 60 * 1000): void {
		if (this.isUnloading || !this.cfg.keepDeviceClock) {
			return;
		}
		this.clockTimer = this.setTimeout(() => {
			this.timeHost
				.checkDeviceClocks(this.getTimeHostAdapter())
				.catch((err) =>
					this.log.debug(
						`Device clock sync error: ${(err as Error).message}`,
					),
				)
				.finally(() => this.scheduleClockCheck());
		}, delayMs);
	}

	private async stopWithTimeout(
		label: string,
		stopPromise: Promise<unknown>,
		timeoutMs = 1500,
	): Promise<void> {
		let timer: ioBroker.Timeout | undefined;
		try {
			await Promise.race([
				stopPromise,
				new Promise<void>((resolve) => {
					timer = this.setTimeout(() => {
						this.log.debug(
							`${label} stop timed out after ${timeoutMs}ms during unload`,
						);
						resolve();
					}, timeoutMs);
				}),
			]);
		} finally {
			if (timer) {
				this.clearTimeout(timer);
			}
		}
	}

	private async onUnload(callback: () => void): Promise<void> {
		try {
			this.isUnloading = true;
			// Cancel pending appliance requests and running mDNS discoveries
			this.abortController.abort();
			if (this.pollTimer) {
				this.clearTimeout(this.pollTimer);
			}
			if (this.clockTimer) {
				this.clearTimeout(this.clockTimer);
				this.clockTimer = undefined;
			}
			await Promise.allSettled([
				this.stopWithTimeout(
					'TimeServer',
					this.timeHost.stop(this.getTimeHostAdapter()),
				),
				this.pushListener
					? this.stopWithTimeout(
							'PushListener',
							this.pushListener.stop(),
						).then(() => {
							this.pushListener = undefined;
						})
					: Promise.resolve(),
			]);
			await this.setStateAsync('info.connection', {
				val: false,
				ack: true,
			});
			await Promise.allSettled(
				Array.from(this.devices.values())
					.filter((dev): dev is ManagedDevice & { serial: string } =>
						Boolean(dev.serial),
					)
					.map(async (dev) => {
						await Promise.allSettled([
							this.setStateAsync(`${dev.serial}.info.connected`, {
								val: false,
								ack: true,
							}),
							this.setStateAsync(`${dev.serial}.info.unreach`, {
								val: true,
								ack: true,
							}),
							angebotLeeren(this, dev.serial),
						]);
					}),
			);
			this.log.info('Cleaned up miele-unbound adapter on unload');
			callback();
		} catch {
			callback();
		}
	}
}

if (require.main === module) {
	(() => new MieleUnbound())();
} else {
	module.exports = (options: Partial<utils.AdapterOptions>) =>
		new MieleUnbound(options);
}
