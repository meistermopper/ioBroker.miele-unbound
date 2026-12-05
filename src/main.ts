import fs from 'node:fs';
import path from 'node:path';
import * as utils from '@iobroker/adapter-core';
import { MieleDeviceApi } from './lib/api.js';
import { type BackupData, MieleBackup } from './lib/backup.js';
import {
	calculateClockDeviation,
	checkClockAdjustment,
	createClockPayload,
	getTimeZone,
} from './lib/clock.js';
import {
	buildAuthorizeUrl,
	exchangeCode,
	fetchGroupKey,
	type OAuthChallenge,
	parseRedirectUrl,
} from './lib/cloud.js';
import { MieleCrypto } from './lib/crypto.js';
import {
	deriveLocalControl,
	formatCommandError,
	formatStateDiagnostic,
	parseRemoteEnable,
	sanitizeModelName,
	sanitizeRemainingTime,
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
import { MieleTimeServer } from './lib/timeserver.js';
import type {
	AdapterConfig,
	MieleIdentResponse,
	MieleStateResponse,
	MieleTimeSyncResponse,
	StateDefinition,
} from './lib/types.js';
import {
	registerUsedResource,
	type UsedResourceAdapter,
} from './lib/usedResources.js';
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

/** Upper bound of per-client time server channels to avoid unbounded object creation */
const MAX_TIME_SERVER_CLIENTS = 50;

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
	private timeServer?: MieleTimeServer;
	private timeServerRequests = 0;
	private timeServerClients: Map<string, { count: number }> = new Map();
	private timeServerChain: Promise<void> = Promise.resolve();
	private clockTimer?: ioBroker.Timeout;
	private clockInitializedDevices: Set<string> = new Set();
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

	private async onReady(): Promise<void> {
		this.isUnloading = false;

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

		for (const [ip, dev] of this.devices.entries()) {
			if (this.isUnloading) {
				return;
			}
			if (!dev.api) {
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

				if (!dev.route || !dev.serial) {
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
					await this.processState(dev, state, requestedAt);
				} catch (stateErr) {
					// Appliance is reachable; a state write failure must not mark it as disconnected
					this.log.warn(
						`Failed to update states for ${ip}: ${(stateErr as Error).message}`,
					);
				}
				dev.nextPoll =
					Date.now() + getDeviceIntervalMs(dev, activeMs, idleMs);
			} catch (err) {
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
					await this.setStateAsync(`${dev.serial}.info.connected`, {
						val: false,
						ack: true,
					});
					await this.setStateAsync(`${dev.serial}.info.unreach`, {
						val: true,
						ack: true,
					});
					await this.updateCapabilities(dev.serial, false).catch(
						() => {},
					);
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
		for (const [otherIp, other] of this.devices) {
			if (otherIp !== dev.ip && other.serial === serial) {
				this.log.info(
					`Appliance ${serial} moved from ${otherIp} to ${dev.ip} - removing stale entry`,
				);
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
				`Discarding outdated state snapshot for ${dev.serial}`,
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
			`[${sId}] RemoteEnable ${JSON.stringify(state.RemoteEnable)} -> fullRemoteControl: ${remote.fullRemoteControl}, smartGrid: ${remote.smartGrid}, mobileStart: ${remote.mobileStart}`,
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
		const deviceType =
			dev && dev.deviceType !== undefined
				? dev.deviceType
				: Number(await readVal('info.deviceType'));
		const statusVal = await readVal('state.status');
		const status =
			statusVal !== null && statusVal !== undefined
				? Number(statusVal)
				: null;
		const mobileStart = Boolean(await readVal('state.mobileStart'));
		const verbunden =
			connected !== undefined
				? connected
				: Boolean(await readVal('info.connected'));
		let lichtVal = await readVal('state.light');
		if (lichtVal === null || lichtVal === undefined) {
			lichtVal = await readVal('sensors.light');
		}
		const licht = typeof lichtVal === 'boolean' ? lichtVal : null;

		const z = {
			deviceType,
			status,
			mobileStart,
			verbunden,
			licht,
		};
		const activeOffers = angebot(z);

		for (const [befehl, kannState] of Object.entries(KANN_ID)) {
			const targetVal = activeOffers.includes(befehl);
			const cur = await this.getStateAsync(
				`${serial}.control.${kannState}`,
			);
			if (!cur || cur.val !== targetVal) {
				await this.setStateAsync(`${serial}.control.${kannState}`, {
					val: targetVal,
					ack: true,
				});
			}
		}

		const canSelect = kannProgrammWaehlen(z);
		const curSelect = await this.getStateAsync(
			`${serial}.control.canSelectProgram`,
		);
		if (!curSelect || curSelect.val !== canSelect) {
			await this.setStateAsync(`${serial}.control.canSelectProgram`, {
				val: canSelect,
				ack: true,
			});
		}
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
		if (!obj?.command) {
			return;
		}
		if (obj.command.startsWith('dm:')) {
			return;
		}

		const respond = (response: unknown): void => {
			if (obj.callback) {
				this.sendTo(obj.from, obj.command, response, obj.callback);
			}
		};

		try {
			switch (obj.command) {
				case 'getAuthorizeUrl': {
					const cc =
						(obj.message as { country?: string })?.country ||
						this.cfg.country ||
						'de';
					const { url, challenge } = buildAuthorizeUrl(cc);
					this.currentChallenge = challenge;
					try {
						fs.writeFileSync(
							this.getChallengeFilePath(),
							JSON.stringify(challenge),
							'utf8',
						);
					} catch {
						// Ignore file write failure
					}
					respond({
						success: true,
						url,
						openUrl: url,
						window: '_blank',
					});
					break;
				}

				case 'fetchGroupKey': {
					const msg = obj.message as { redirectUrl?: string };
					const redirectUrl =
						msg?.redirectUrl || this.cfg.redirectUrl || '';

					if (!redirectUrl) {
						respond({
							success: false,
							error: 'No redirect URL provided',
						});
						return;
					}

					let challenge = this.currentChallenge;
					if (!challenge) {
						try {
							const p = this.getChallengeFilePath();
							if (fs.existsSync(p)) {
								challenge = JSON.parse(
									fs.readFileSync(p, 'utf8'),
								);
								this.currentChallenge = challenge;
							}
						} catch {
							// Ignore file read failure
						}
					}
					if (!challenge) {
						const cc = this.cfg.country || 'de';
						challenge = buildAuthorizeUrl(cc).challenge;
					}

					const code = parseRedirectUrl(redirectUrl, challenge.state);
					const tokenRes = await exchangeCode(challenge, code);
					const keyRes = await fetchGroupKey(tokenRes.access_token);

					try {
						const p = this.getChallengeFilePath();
						if (fs.existsSync(p)) {
							fs.unlinkSync(p);
						}
					} catch {
						// Ignore file remove failure
					}

					// Store credentials
					await this.updateConfig({
						groupId: keyRes.groupId,
						groupKey: keyRes.groupKey,
						manualGroupId: keyRes.groupId,
						manualGroupKey: keyRes.groupKey,
					});

					if (!this.mc) {
						try {
							this.mc = new MieleCrypto(
								keyRes.groupId,
								keyRes.groupKey,
							);
						} catch (e) {
							this.log.error(
								`Failed to initialize crypto: ${(e as Error).message}`,
							);
						}
					}

					if (this.devices.size === 0) {
						this.triggerDiscovery();
					}

					this.log.info(
						`Successfully retrieved and stored GroupID for household (${keyRes.devices.length} appliances)`,
					);
					respond({
						success: true,
						groupId: keyRes.groupId,
						deviceCount: keyRes.devices.length,
						result: `GroupID: ${keyRes.groupId}\nGroupKey successfully retrieved and stored! (${keyRes.devices.length} appliances found).`,
						toast: `GroupKey retrieved successfully! (${keyRes.devices.length} appliances found)`,
						native: {
							groupId: keyRes.groupId,
							groupKey: keyRes.groupKey,
							manualGroupId: keyRes.groupId,
							manualGroupKey: keyRes.groupKey,
						},
					});
					break;
				}

				case 'exportBackup': {
					const msg = obj.message as {
						passphrase?: string;
						groupId?: string;
						manualGroupId?: string;
						groupKey?: string;
						manualGroupKey?: string;
					};
					const passphrase =
						msg?.passphrase || this.cfg.backupPassphrase;
					if (!passphrase || passphrase.trim().length < 4) {
						respond({
							success: false,
							error: 'Passphrase must be at least 4 characters long',
						});
						return;
					}

					const cfg = this.cfg;
					const groupId = (
						msg?.groupId ||
						msg?.manualGroupId ||
						cfg.groupId ||
						cfg.manualGroupId ||
						''
					).trim();
					const groupKey = (
						msg?.groupKey ||
						msg?.manualGroupKey ||
						cfg.groupKey ||
						cfg.manualGroupKey ||
						''
					).trim();

					if (!groupId || !groupKey) {
						respond({
							success: false,
							error: 'No credentials to export! Please perform pairing or enter GroupID and GroupKey first.',
							result: 'Error: No credentials found! Please perform pairing or enter Household GroupID and GroupKey first.',
						});
						return;
					}

					try {
						const backupStr = MieleBackup.encrypt(
							{
								groupId,
								groupKey,
								manualDevices: cfg.manualDevices,
							},
							passphrase,
						);

						respond({
							success: true,
							backup: backupStr,
							result: `Encrypted backup generated successfully for GroupID ${groupId}!\n\nIMPORTANT: Please copy and store this backup string in your password manager now! For security reasons, it will disappear after saving and closing.`,
							toast: 'Backup generated! Please save the string to your password manager.',
							native: {
								backupExportPayload: backupStr,
								backupPayload: backupStr,
							},
						});
					} catch (err) {
						respond({
							success: false,
							error: (err as Error).message,
						});
					}
					break;
				}

				case 'importBackup': {
					const msg = obj.message as {
						backup?: string;
						passphrase?: string;
					};
					const passphrase = (
						msg?.passphrase ||
						this.cfg.backupPassphrase ||
						''
					).trim();
					const backupStr = (
						typeof msg?.backup === 'string' ? msg.backup : ''
					).trim();

					// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional literal check for unexpanded placeholder
					if (!backupStr || backupStr === '${data.backupPayload}') {
						respond({
							success: false,
							error: 'Backup data is empty! Please paste a valid backup string into the field.',
						});
						return;
					}
					if (!passphrase) {
						respond({
							success: false,
							error: 'Passphrase is required to decrypt the backup data.',
						});
						return;
					}

					try {
						let data: BackupData;
						try {
							data = MieleBackup.decrypt(backupStr, passphrase);
						} catch (firstErr) {
							// Graceful fallback if the backup was created during earlier test with literal placeholder
							try {
								data = MieleBackup.decrypt(
									backupStr,
									// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional literal fallback
									'${data.backupPassphrase}',
								);
							} catch {
								throw firstErr;
							}
						}

						if (!data.groupId || !data.groupKey) {
							respond({
								success: false,
								error: 'Backup contains no credentials (empty GroupID or GroupKey)!',
								result: 'Error: The decrypted backup contains no credentials!',
							});
							return;
						}

						const restoredManualDevices =
							data.manualDevices || this.cfg.manualDevices;
						const disableAutoDiscovery =
							Array.isArray(restoredManualDevices) &&
							restoredManualDevices.some(
								(d) => d.ip?.trim() && d.enabled !== false,
							);

						await this.updateConfig({
							manualGroupId: data.groupId,
							manualGroupKey: data.groupKey,
							groupId: data.groupId,
							groupKey: data.groupKey,
							manualDevices: restoredManualDevices,
							...(disableAutoDiscovery
								? { autoDiscovery: false }
								: {}),
						});

						this.log.info(
							`Successfully restored configuration from backup (GroupID: ${data.groupId})`,
						);
						respond({
							success: true,
							groupId: data.groupId,
							result: `Backup successfully restored! (GroupID: ${data.groupId})`,
							toast: `Backup restored! GroupID: ${data.groupId}`,
							native: {
								manualGroupId: data.groupId,
								manualGroupKey: data.groupKey,
								groupId: data.groupId,
								groupKey: data.groupKey,
								manualDevices: restoredManualDevices,
								...(disableAutoDiscovery
									? { autoDiscovery: false }
									: {}),
							},
						});
					} catch (err) {
						this.log.warn(
							`Failed to restore backup: ${(err as Error).message}`,
						);
						respond({
							success: false,
							error: (err as Error).message,
						});
					}
					break;
				}

				case 'discover': {
					const discovered = await MieleDiscovery.discover(
						4000,
						undefined,
						{
							setTimeout: (fn, ms) => this.setTimeout(fn, ms),
							clearTimeout: (id) =>
								this.clearTimeout(id as ioBroker.Timeout),
						},
						this.abortController.signal,
					);
					respond({ success: true, devices: discovered });
					break;
				}

				default:
					respond({ error: `Unsupported command: ${obj.command}` });
					break;
			}
		} catch (err) {
			this.log.error(
				`Message handler error for ${obj.command}: ${(err as Error).message}`,
			);
			respond({ success: false, error: (err as Error).message });
		}
	}

	private sanitizeId(id: string): string {
		return id.replace(/[^A-Za-z0-9-_]/g, '_');
	}

	private getChallengeFilePath(): string {
		try {
			return path.join(
				utils.getAbsoluteDefaultDataDir(),
				`miele_oauth_challenge_${this.namespace}.json`,
			);
		} catch {
			return path.join(
				process.cwd(),
				`.miele_oauth_challenge_${this.namespace}.json`,
			);
		}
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
					this.log.debug(`Push update received for device ${route}`);
					await this.processState(dev, state as MieleStateResponse);
					const activeMs = (cfg.pollIntervalActive || 5) * 1000;
					const idleMs = (cfg.pollIntervalIdle || 20) * 1000;
					dev.nextPoll =
						Date.now() + getDeviceIntervalMs(dev, activeMs, idleMs);
					this.scheduleNextPoll();
				} else {
					this.log.debug(
						`Push update received for unknown device ${route}, triggering discovery`,
					);
					if (cfg.autoDiscovery) {
						this.triggerDiscovery();
					}
				}
			},
		});
		this.pushListener.start();
	}

	/**
	 * Starts the built-in Miele time server if configured.
	 */
	private async startTimeServer(): Promise<void> {
		const cfg = this.cfg;
		if (!cfg.timeServer) {
			const obj = await this.getObjectAsync('info.timeServer.running');
			if (obj) {
				await this.setStateAsync('info.timeServer.running', {
					val: false,
					ack: true,
				});
			}
			return;
		}

		const lang = cfg.language || 'de';
		await this.setObjectNotExistsAsync('info.timeServer', {
			type: 'channel',
			common: {
				name: lang === 'de' ? 'Miele-Zeitdienst' : 'Miele time server',
			},
			native: {},
		});
		await this.setObjectNotExistsAsync('info.timeServer.clients', {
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
			await this.setObjectNotExistsAsync(`info.timeServer.${id}`, {
				type: 'state',
				common: { name, type, role, read: true, write: false, def },
				native: {},
			});
		}

		const previousRequests = await this.getStateAsync(
			'info.timeServer.requests',
		);
		this.timeServerRequests =
			previousRequests && typeof previousRequests.val === 'number'
				? previousRequests.val
				: 0;
		this.timeServerClients.clear();

		const port = Math.round(Number(cfg.timeServerPort)) || 8780;
		const bind = (cfg.timeServerBind || '').trim();

		this.timeServer = new MieleTimeServer({
			port,
			bind,
			log: this.log,
			onHit: (ip, timestamp) => {
				this.timeServerChain = this.timeServerChain
					.then(() => this.recordTimeRequest(ip, timestamp))
					.catch((err) =>
						this.log.warn(
							`Time server: could not update states: ${(err as Error).message}`,
						),
					);
			},
		});

		try {
			await this.timeServer.start();
			this.log.info(
				`Miele time server listening on ${bind || '*'}:${port}`,
			);
			registerUsedResource(
				this as unknown as UsedResourceAdapter,
				'tcpPort',
				bind ? { port, bind } : { port },
			).catch(() => {});
			await this.setStateAsync('info.timeServer.running', {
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
			this.log.error(
				`Miele time server could not start on ${bind || '*'}:${port}: ${err.message}${hint}`,
			);
			await this.setStateAsync('info.timeServer.running', {
				val: false,
				ack: true,
			});
		}
	}

	/**
	 * Records an answered time query in adapter states.
	 */
	private async recordTimeRequest(
		ip: string,
		timestamp: number,
	): Promise<void> {
		if (this.isUnloading) {
			return;
		}
		this.timeServerRequests++;
		await this.setStateAsync('info.timeServer.requests', {
			val: this.timeServerRequests,
			ack: true,
		});
		await this.setStateAsync('info.timeServer.lastRequest', {
			val: timestamp,
			ack: true,
		});
		await this.setStateAsync('info.timeServer.lastClient', {
			val: ip,
			ack: true,
		});

		const sanitizedIp = this.sanitizeId(ip.replace(/[.:]/g, '_'));
		const clientChannel = `info.timeServer.clients.${sanitizedIp}`;
		let client = this.timeServerClients.get(clientChannel);

		if (!client && this.timeServerClients.size >= MAX_TIME_SERVER_CLIENTS) {
			// Beyond the client limit only the total counters are tracked
			return;
		}

		if (!client) {
			const lang = this.cfg.language || 'de';
			await this.setObjectNotExistsAsync(clientChannel, {
				type: 'channel',
				common: { name: ip },
				native: {},
			});
			await this.setObjectNotExistsAsync(`${clientChannel}.requests`, {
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
			});
			await this.setObjectNotExistsAsync(`${clientChannel}.lastRequest`, {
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
			});

			const existingState = await this.getStateAsync(
				`${clientChannel}.requests`,
			);
			client = {
				count:
					existingState && typeof existingState.val === 'number'
						? existingState.val
						: 0,
			};
			this.timeServerClients.set(clientChannel, client);
		}

		client.count++;
		await this.setStateAsync(`${clientChannel}.requests`, {
			val: client.count,
			ack: true,
		});
		await this.setStateAsync(`${clientChannel}.lastRequest`, {
			val: timestamp,
			ack: true,
		});
	}

	/**
	 * Checks appliance clocks against local process time and adjusts if necessary.
	 */
	private async checkDeviceClocks(): Promise<void> {
		const zone = getTimeZone();
		for (const [ip, dev] of this.devices) {
			if (this.isUnloading) {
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
				this.log.debug(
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
				this.log.debug(
					`Device clock ${dev.serial} (${ip}): TimeSync without usable DateTime`,
				);
				continue;
			}

			await this.initDeviceClockStates(dev.serial);
			await this.setStateAsync(
				`${dev.serial}.info.timeSync.lastDeviation`,
				{
					val: deviationS,
					ack: true,
				},
			);

			if (!shouldAdjust) {
				this.log.debug(
					`Device clock ${dev.serial} (${ip}): deviation ${deviationS} s, within limit`,
				);
				continue;
			}

			const payload = createClockPayload(Date.now(), zone);
			let status = 0;
			try {
				status = await dev.api.put(resource, payload);
			} catch (e) {
				this.log.warn(
					`Device clock ${dev.serial} (${ip}): setting clock failed (${(e as Error).message})`,
				);
				continue;
			}

			if (status < 200 || status >= 300) {
				this.log.warn(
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

			this.log.info(
				`Device clock ${dev.serial} (${ip}): was ${beforeStr} (${sign}${deviationS} s against local time ${zone}), set to local time${afterStr}`,
			);
			await this.setStateAsync(`${dev.serial}.info.timeSync.lastSet`, {
				val: Date.now(),
				ack: true,
			});
		}
	}

	/**
	 * Initializes appliance clock synchronization data points.
	 */
	private async initDeviceClockStates(serial: string): Promise<void> {
		if (this.clockInitializedDevices.has(serial)) {
			return;
		}
		const lang = this.cfg.language || 'de';
		await this.setObjectNotExistsAsync(`${serial}.info.timeSync`, {
			type: 'folder',
			common: {
				name: lang === 'de' ? 'Geräteuhr' : 'Appliance clock',
			},
			native: {},
		});
		await this.setObjectNotExistsAsync(`${serial}.info.timeSync.lastSet`, {
			type: 'state',
			common: {
				name: lang === 'de' ? 'Uhr zuletzt gestellt' : 'Clock last set',
				type: 'number',
				role: 'date',
				read: true,
				write: false,
				def: 0,
			},
			native: {},
		});
		await this.setObjectNotExistsAsync(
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
		);
		this.clockInitializedDevices.add(serial);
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
			this.checkDeviceClocks()
				.catch((err) =>
					this.log.debug(
						`Device clock sync error: ${(err as Error).message}`,
					),
				)
				.finally(() => this.scheduleClockCheck());
		}, delayMs);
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
			if (this.timeServer) {
				await this.timeServer.stop();
				this.timeServer = undefined;
				await this.setStateAsync('info.timeServer.running', {
					val: false,
					ack: true,
				});
			}
			if (this.pushListener) {
				await this.pushListener.stop();
				this.pushListener = undefined;
			}
			await this.setStateAsync('info.connection', {
				val: false,
				ack: true,
			});
			for (const dev of this.devices.values()) {
				if (!dev.serial) {
					continue;
				}
				await this.setStateAsync(`${dev.serial}.info.connected`, {
					val: false,
					ack: true,
				});
				await this.setStateAsync(`${dev.serial}.info.unreach`, {
					val: true,
					ack: true,
				});
				await angebotLeeren(this, dev.serial);
			}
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
