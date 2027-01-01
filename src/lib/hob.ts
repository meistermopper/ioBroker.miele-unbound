import { sanitizeModelName } from './definitions.js';
import type { MieleStateResponse } from './types.js';

/** Miele device type for induction hobs. */
export const INDUCTION_HOB_DEVICE_TYPE = 27;

const BYTE0_RUNNING = 0x05;
const BYTE0_NO_PLATE = 0x0d;
const MAX_STEP = 9;
const HALF_STEP_FLAG = 0x10;
const BOOSTER_MASK = 0xc0;
const BOOSTER_ACTIVE = 0x40;

export interface HobModelSpec {
	pattern: RegExp;
	plates: number;
	positions: { en: string; de: string }[] | null;
	lengths: number[];
	stepFromPlateStep: boolean;
}

const HOB_MODELS: HobModelSpec[] = [
	{
		pattern: /^KMDA7876(?!\d)/,
		plates: 4,
		positions: [
			{ en: 'Front left', de: 'Links vorne' },
			{ en: 'Rear left', de: 'Links hinten' },
			{ en: 'Rear right', de: 'Rechts hinten' },
			{ en: 'Front right', de: 'Rechts vorne' },
		],
		lengths: [66],
		stepFromPlateStep: false,
	},
	{
		pattern: /^KM7678(?!\d)/,
		plates: 6,
		positions: null,
		lengths: [62, 66],
		stepFromPlateStep: true,
	},
];

export interface HobPlateReading {
	step: number | null;
	booster: boolean | null;
	minutes: number | null;
}

export interface HobStateReading {
	active: number | null;
	plates: HobPlateReading[];
}

/**
 * Returns the known hob layout spec for KMDA7876 / KM7678 induction hobs,
 * or null for all other appliances.
 */
export function getHobModel(
	techType: unknown,
	deviceType: unknown,
): HobModelSpec | null {
	if (Number(deviceType) !== INDUCTION_HOB_DEVICE_TYPE) {
		return null;
	}
	const clean = sanitizeModelName(
		typeof techType === 'string' ? techType : '',
	)
		.replace(/\s+/g, '')
		.toUpperCase();
	return HOB_MODELS.find((m) => m.pattern.test(clean)) || null;
}

function parseExtendedBytes(hex: unknown, spec: HobModelSpec): Buffer | null {
	if (typeof hex !== 'string' || !/^([0-9a-f]{2})+$/i.test(hex.trim())) {
		return null;
	}
	const buf = Buffer.from(hex.trim(), 'hex');
	if (
		!spec.lengths.includes(buf.length) ||
		(buf[0] !== BYTE0_RUNNING && buf[0] !== BYTE0_NO_PLATE) ||
		(buf[6] & HALF_STEP_FLAG) !== 0
	) {
		return null;
	}
	if (spec.positions && ((buf[7] >> 1) & 0x0f) !== spec.plates) {
		return null;
	}
	for (let i = 0; buf[0] === BYTE0_NO_PLATE && i < spec.plates; i++) {
		if (buf[8 + 3 * i] !== 0) {
			return null;
		}
	}
	return buf;
}

function parseBooster(statusByte: number, step: number): boolean | null {
	const bits = statusByte & BOOSTER_MASK;
	if (bits === 0) {
		return false;
	}
	return bits === BOOSTER_ACTIVE && step === MAX_STEP ? true : null;
}

function parseTimer(
	minutes: number,
	hours: number,
	crossCheck: unknown,
): number | null {
	if (minutes > 59 || hours > 23) {
		return null;
	}
	const total = hours * 60 + minutes;
	if (total === 0) {
		return Number(crossCheck) > 0 ? null : 0;
	}
	if (
		hours > 0 &&
		crossCheck !== total &&
		crossCheck !== minutes * 60 + hours
	) {
		return null;
	}
	return total;
}

/**
 * Decodes per-zone power step, booster flag, and timer remaining minutes
 * from /State (read-only; hobs are never switched remotely).
 */
export function readHobPlates(
	state: MieleStateResponse,
	techType: unknown,
	deviceType: unknown,
): HobStateReading | null {
	const spec = getHobModel(techType, deviceType);
	if (!spec) {
		return null;
	}
	const indices = Array.from({ length: spec.plates }, (_, i) => i);
	const buf = parseExtendedBytes(state.ExtendedState, spec);
	let steps: number[] = buf ? indices.map((i) => buf[8 + 3 * i]) : [];

	if (spec.stepFromPlateStep) {
		const plateStep = state.PlateStep;
		const valid =
			Array.isArray(plateStep) &&
			plateStep.length === spec.plates &&
			(!buf || indices.every((i) => plateStep[i] === steps[i]));
		steps = valid ? (plateStep as number[]) : [];
	}

	const remArr = Array.isArray(state.PlateRemainingMinutes)
		? state.PlateRemainingMinutes
		: undefined;

	const plates: HobPlateReading[] = indices.map((i) => {
		const step = steps[i];
		if (!Number.isInteger(step) || step < 0 || step > MAX_STEP) {
			return { step: null, booster: null, minutes: null };
		}
		const crossCheck = remArr ? remArr[i] : undefined;
		return {
			step,
			booster: buf ? parseBooster(buf[9 + 3 * i], step) : null,
			minutes: buf
				? parseTimer(buf[28 + 4 * i], buf[29 + 4 * i], crossCheck)
				: null,
		};
	});

	const active = plates.some((p) => p.step === null)
		? null
		: plates.filter((p) => Number(p.step) > 0).length;

	return { active, plates };
}

/**
 * Flattens decoded hob zone values into `state.*` sub-IDs.
 */
export function getHobStateValues(
	state: MieleStateResponse,
	techType: unknown,
	deviceType: unknown,
): Array<{ sub: string; val: number | boolean | null }> {
	const reading = readHobPlates(state, techType, deviceType);
	if (!reading) {
		return [];
	}
	return [
		{ sub: 'platesActive', val: reading.active },
		...reading.plates.flatMap((p, i) => [
			{ sub: `plate${i + 1}Step`, val: p.step },
			{ sub: `plate${i + 1}Booster`, val: p.booster },
			{ sub: `plate${i + 1}RemainingMinutes`, val: p.minutes },
		]),
	];
}

/**
 * Returns object definitions for known hob zone states (without `def`, so no
 * fake 0/false values appear before the first valid reading).
 */
export function getHobStateObjects(
	techType: unknown,
	deviceType: unknown,
	lang: string,
): Array<{ sub: string; common: ioBroker.StateCommon }> {
	const spec = getHobModel(techType, deviceType);
	if (!spec) {
		return [];
	}
	const isDe = lang === 'de';
	const out: Array<{ sub: string; common: ioBroker.StateCommon }> = [
		{
			sub: 'platesActive',
			common: {
				name: isDe ? 'Aktive Kochzonen' : 'Active cooking zones',
				role: 'value',
				type: 'number',
				read: true,
				write: false,
			},
		},
	];

	for (let n = 1; n <= spec.plates; n++) {
		const pos = spec.positions
			? isDe
				? spec.positions[n - 1].de
				: spec.positions[n - 1].en
			: isDe
				? `Kochzone ${n}`
				: `Zone ${n}`;

		out.push(
			{
				sub: `plate${n}Step`,
				common: {
					name: isDe ? `${pos} – Stufe` : `${pos} – Step`,
					role: 'value',
					type: 'number',
					read: true,
					write: false,
				},
			},
			{
				sub: `plate${n}Booster`,
				common: {
					name: isDe ? `${pos} – Booster` : `${pos} – Booster`,
					role: 'indicator',
					type: 'boolean',
					read: true,
					write: false,
				},
			},
			{
				sub: `plate${n}RemainingMinutes`,
				common: {
					name: isDe ? `${pos} – Timer` : `${pos} – Timer`,
					role: 'value.interval',
					type: 'number',
					unit: 'min',
					read: true,
					write: false,
				},
			},
		);
	}
	return out;
}
