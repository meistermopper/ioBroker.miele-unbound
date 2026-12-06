import type { MieleDeviceApi } from './api.js';
import {
	type LifetimeCounterSnapshot,
	MieleEco,
	protokollZeileKontext,
	verbrauchAusZaehlern,
} from './eco.js';

export interface ContextDevice {
	serial?: string;
	route?: string;
	deviceType?: number;
	active: boolean;
	api?: MieleDeviceApi;
	cycleRunning?: boolean;
	contextRejections?: number;
	lastContextQueryTs?: number;
	contextCounters?: LifetimeCounterSnapshot;
	contextStartCounters?: LifetimeCounterSnapshot;
}

export interface DeviceContextHost {
	language?: string;
	log: { debug: (msg: string) => void };
	setObjectNotExistsAsync: (
		id: string,
		obj: ioBroker.SettableObject,
	) => Promise<unknown>;
	setStateAsync: (
		id: string,
		state: ioBroker.SettableState,
	) => Promise<unknown>;
}

/**
 * Queries DOP2 leaf 2/1585 (GLOBAL_DeviceContext) to populate lifetime counters,
 * last-cycle values, dos containers, and counter-delta cycle consumption.
 */
export async function pollDeviceContext(
	host: DeviceContextHost,
	dev: ContextDevice,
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
			host.log.debug(
				`Context 2/1585 HTTP ${res.status} (${dev.contextRejections || 0}/${maxRejections})`,
			);
			return;
		}
		dev.contextRejections = 0;
		const ctx = MieleEco.parseLeaf2_1585(res.body);
		host.log.debug(
			`Context 2/1585 HTTP 200 - ${protokollZeileKontext(ctx)}`,
		);
		if (!ctx.hatAttribute) {
			return;
		}

		const sId = dev.serial;
		const baseLang: 'de' | 'en' = host.language === 'de' ? 'de' : 'en';
		let ecoChannelEnsured = false;
		const ensureEcoChannel = async (): Promise<void> => {
			if (ecoChannelEnsured) {
				return;
			}
			await host.setObjectNotExistsAsync(`${sId}.eco`, {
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
			await host.setObjectNotExistsAsync(`${sId}.eco.${sub}`, {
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
			await host.setStateAsync(`${sId}.eco.${sub}`, {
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
			if (justStarted || (isCycleRunning && !dev.contextStartCounters)) {
				dev.contextStartCounters = snapshot;
			}
			if (justEnded && dev.contextStartCounters) {
				const diff = verbrauchAusZaehlern(
					dev.contextStartCounters,
					snapshot,
				);
				dev.contextStartCounters = undefined;
				const has2_6195 = dev.deviceType === 1 || dev.deviceType === 24;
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
		host.log.debug(`Context 2/1585 read failed: ${(err as Error).message}`);
	}
}
