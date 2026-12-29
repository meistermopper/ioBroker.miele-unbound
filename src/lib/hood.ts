import type { MieleDeviceApi } from './api.js';
import { sanitizeModelName } from './definitions.js';
import type { MieleStateResponse } from './types.js';

/** Miele device type for cooker hoods. */
export const HOOD_DEVICE_TYPE = 18;

/** Highest writable fan level (0 = off, 1..3 = steps, 4 = booster). */
export const HOOD_FAN_MAX = 4;

const VERIFY_ATTEMPTS = 5;
const VERIFY_INTERVAL_MS = 2000;

/**
 * Returns true only for older cooker hoods (device type 18, ProtocolVersion 2)
 * that reject DOP2 with HTTP 404 and accept DOP1 POST Devices/<route>/DOP/.
 */
export function supportsHoodDop1(
	deviceType: number | string | null | undefined,
	protocolVersion: number | string | null | undefined,
): boolean {
	return (
		Number(deviceType) === HOOD_DEVICE_TYPE && Number(protocolVersion) === 2
	);
}

function buildDop1Request(objectHex: string, bytes: number[]): string {
	const hex = Buffer.from(bytes).toString('hex').toUpperCase();
	return JSON.stringify({ Request: `${objectHex}0200${hex}` });
}

/**
 * Builds DOP1 object 8E01 payload to set cooker hood fan level (0..4).
 */
export function buildHoodFanPayload(level: number): string {
	if (!Number.isInteger(level) || level < 0 || level > HOOD_FAN_MAX) {
		throw new RangeError(
			`fan level must be a whole number from 0 to ${HOOD_FAN_MAX}`,
		);
	}
	return buildDop1Request('8E01', [0x00, 0xff, level, 0x00]);
}

/**
 * Builds DOP1 object 1400 payload to toggle cooker hood hob light.
 */
export function buildHoodLightPayload(on: boolean): string {
	const warm = on ? 0xff : 0x00;
	return buildDop1Request('1400', [
		0x02,
		0x01,
		on ? 0x04 : 0x00,
		0,
		0,
		0,
		0,
		0,
		0,
		warm,
		warm,
		0,
		0,
	]);
}

export interface HoodControlResult {
	ok: boolean;
	path: string;
	status: number | null;
	text: string;
}

/**
 * Switches cooker hood light or fan level via DOP1 (with PUT State Light fallback)
 * and polls /State to verify the appliance applied the command.
 */
export async function controlHoodDop1(
	api: Pick<MieleDeviceApi, 'anfrage' | 'getState'>,
	route: string,
	target: { light?: boolean; fanLevel?: number },
	opts: {
		log: { debug: (msg: string) => void };
		waitMs: (ms: number) => Promise<void>;
		name?: string;
	},
): Promise<HoodControlResult> {
	const isLight = typeof target.light === 'boolean';
	const label = isLight
		? `light ${target.light ? 'on' : 'off'}`
		: `fan level ${target.fanLevel}`;
	const name = opts.name || 'hood';
	const dop1Body = isLight
		? buildHoodLightPayload(Boolean(target.light))
		: buildHoodFanPayload(Number(target.fanLevel));
	let lastState: MieleStateResponse | null = null;

	const isAtTarget = async (): Promise<boolean> => {
		try {
			lastState = await api.getState(route);
		} catch (err) {
			opts.log.debug(
				`${name}: ${label} - State not readable: ${(err as Error).message}`,
			);
			return false;
		}
		return isLight
			? Boolean(lastState) && lastState?.Light === (target.light ? 1 : 2)
			: Boolean(lastState) &&
					lastState?.VentilationStep === target.fanLevel;
	};

	const send = async (
		method: string,
		subPath: string,
		body: string,
	): Promise<number | null> => {
		try {
			const res = await api.anfrage(
				method,
				`Devices/${route}/${subPath}`,
				body,
			);
			const respText = res.body?.length
				? res.body.toString('utf8').trim()
				: '(empty)';
			opts.log.debug(
				`${name}: ${label} - ${method} ${subPath} ${body} -> HTTP ${res.status}, response ${respText}`,
			);
			return res.status;
		} catch (err) {
			opts.log.debug(
				`${name}: ${label} - ${method} ${subPath} ${body} -> ${(err as Error).message}`,
			);
			return null;
		}
	};

	const verify = async (): Promise<boolean> => {
		for (let i = 0; i < VERIFY_ATTEMPTS; i++) {
			await opts.waitMs(VERIFY_INTERVAL_MS);
			if (await isAtTarget()) {
				return true;
			}
		}
		return false;
	};

	if (await isAtTarget()) {
		return {
			ok: true,
			path: 'none',
			status: 200,
			text: `nothing sent, the hood already reports ${label}`,
		};
	}

	let via = 'Dop1';
	let status = await send('POST', 'DOP/', dop1Body);
	let accepted = status === 200 || status === 204;

	if (isLight && !accepted && status !== null) {
		via = 'State';
		status = await send(
			'PUT',
			'State',
			JSON.stringify({ Light: target.light ? 1 : 2 }),
		);
		accepted = status === 200 || status === 204;
	}

	if ((accepted || status === null) && (await verify())) {
		return {
			ok: true,
			path: via,
			status,
			text: `done via ${via}${status === null ? '' : ` (HTTP ${status})`}`,
		};
	}

	let text = `the hood refused the command (HTTP ${status})`;
	if (accepted) {
		text = `accepted via ${via} (HTTP ${status}), but the hood does not report ${label}`;
	} else if (status === null) {
		text = 'no answer from the hood (timeout or connection error)';
	}
	const remoteEnable = (lastState as MieleStateResponse | null)?.RemoteEnable;
	const remoteMain = Array.isArray(remoteEnable) ? remoteEnable[0] : null;
	if (remoteMain === 0) {
		text +=
			' - it reports remote control as off, please switch it on at its panel first';
	}
	return { ok: false, path: via, status, text };
}

const KMDA_HOB_WITH_HOOD = /^KMDA(7634|7876)(?!\d)/;
const KMDA_EXT_LEN = 66;
const KMDA_VENT_BYTE = 62;

/**
 * Returns true for KMDA7634 / KMDA7876 hobs with integrated extractor whose
 * ventilation step is encoded at byte 62 of the 66-byte ExtendedState hex string.
 */
export function isHobWithHood(techType: unknown): boolean {
	return KMDA_HOB_WITH_HOOD.test(
		sanitizeModelName(typeof techType === 'string' ? techType : '')
			.replace(/\s+/g, '')
			.toUpperCase(),
	);
}

/**
 * Augments /State of supported KMDA hobs with VentilationStep (read-only).
 */
export function augmentHobVentilationStep(
	state: MieleStateResponse,
	techType: unknown,
): MieleStateResponse {
	if (!isHobWithHood(techType)) {
		return state;
	}
	const hex = String(state.ExtendedState || '').trim();
	if (hex.length !== KMDA_EXT_LEN * 2 || !/^[0-9a-f]+$/i.test(hex)) {
		return state;
	}
	const step = Number.parseInt(
		hex.slice(KMDA_VENT_BYTE * 2, KMDA_VENT_BYTE * 2 + 2),
		16,
	);
	return step <= HOOD_FAN_MAX ? { ...state, VentilationStep: step } : state;
}
