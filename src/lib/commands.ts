import type { MieleDeviceApi } from './api.js';
import {
	formatCommandError,
	HOB_DEVICE_TYPES,
	shortSerial,
} from './definitions.js';
import { controlHoodDop1, supportsHoodDop1 } from './hood.js';
import { type PowerSwitchResult, schalten } from './power.js';
import { type ProgramSelectResult, programmWaehlen } from './program.js';

export { HOB_DEVICE_TYPES };

export const CONTROL_OPCODES: Record<string, number> = {
	start: 0x01,
	stop: 0x37,
	pause: 0x03,
	powerOn: 0x10,
	powerOff: 0x13,
	lightOn: 0x0d,
	lightOff: 0x0e,
};

export interface CommandDevice {
	ip: string;
	name?: string;
	route?: string;
	deviceType?: number;
	protocolVersion?: number;
	api?: MieleDeviceApi;
	nextPoll?: number;
}

export interface CommandHost {
	allowControl: boolean;
	log: {
		info: (msg: string) => void;
		warn: (msg: string) => void;
		debug: (msg: string) => void;
	};
	getStatesAsync: (
		pattern: string,
	) => Promise<Record<string, ioBroker.State | null | undefined>>;
	getStateAsync: (id: string) => Promise<ioBroker.State | null | undefined>;
	setStateAsync: (
		id: string,
		state: ioBroker.SettableState,
	) => Promise<unknown>;
	waitMs: (ms: number) => Promise<void>;
	findDeviceBySerial: (serial: string) => CommandDevice | undefined;
	triggerImmediatePoll: (dev: CommandDevice) => void;
}

async function completeCommand(
	host: CommandHost,
	id: string,
	command: string,
	reason: string,
	q: ioBroker.SettableState['q'],
	logWarn = true,
): Promise<void> {
	if (logWarn) {
		host.log.warn(`Command '${command}' not executed: ${reason}`);
	}
	try {
		await host.setStateAsync(id, {
			val: false,
			ack: true,
			q,
			c: `not executed: ${reason}`,
		});
	} catch (err) {
		host.log.debug(
			`${id}: could not acknowledge command - ${(err as Error).message}`,
		);
	}
}

/**
 * Discards unacknowledged control states left over before adapter startup
 * so stale user commands are never replayed unexpectedly.
 */
export async function cleanupPendingCommands(
	host: CommandHost,
): Promise<number> {
	let pending: Record<string, ioBroker.State | null | undefined> = {};
	try {
		pending = (await host.getStatesAsync('*.control.*')) || {};
	} catch (err) {
		host.log.debug(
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
		host.log.info(
			`${id}: unacknowledged command from ${since} discarded, not sent to device`,
		);
		try {
			let resetVal: ioBroker.StateValue = false;
			if (id.endsWith('.control.programId')) {
				const curProg = await host.getStateAsync(
					id.replace(/\.control\.programId$/, '.state.programId'),
				);
				resetVal =
					curProg && typeof curProg.val === 'number'
						? curProg.val
						: 0;
			}
			await host.setStateAsync(id, {
				val: resetVal,
				ack: true,
				q: 0x11,
				c: `not executed: still pending at adapter start (set ${since})`,
			});
			count++;
		} catch (err) {
			host.log.debug(
				`${id}: could not acknowledge - ${(err as Error).message}`,
			);
		}
	}
	return count;
}

async function executePowerSwitch(
	host: CommandHost,
	id: string,
	serial: string,
	command: 'powerOn' | 'powerOff',
	dev: CommandDevice,
): Promise<void> {
	if (!dev.api || !dev.route) {
		await completeCommand(
			host,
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
			log: host.log,
			name: dev.name || serial,
			warten: host.waitMs,
		});
	} catch (err) {
		await completeCommand(
			host,
			id,
			command,
			`${serial} - ${(err as Error).message}`,
			0x42,
		);
		return;
	}

	if (!result.angenommen) {
		await completeCommand(
			host,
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
		host.log.warn(`Command '${command}' for ${serial}: ${text}`);
		await host.setStateAsync(id, {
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
	host.log.info(`Command '${command}' sent to ${serial} ${weg}${nachher}`);
	await host.setStateAsync(id, {
		val: false,
		ack: true,
		c: `done ${weg}${nachher}`,
	});

	host.triggerImmediatePoll(dev);
}

async function executeProgramSelect(
	host: CommandHost,
	id: string,
	serial: string,
	programId: number,
	dev: CommandDevice,
): Promise<void> {
	if (!dev.api || !dev.route) {
		host.log.warn(
			`Command 'programId' not executed: appliance ${serial} not connected`,
		);
		await host.setStateAsync(id, {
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
			log: host.log,
			name: dev.name || serial,
			warten: host.waitMs,
		});
	} catch (err) {
		const msg = `${serial} - ${(err as Error).message}`;
		host.log.warn(`Command 'programId' not executed: ${msg}`);
		await host.setStateAsync(id, {
			val: programId,
			ack: true,
			q: 0x42,
			c: `not executed: ${msg}`,
		});
		return;
	}

	if (!result.angenommen) {
		const msg = `${serial}: ${result.fehler}`;
		host.log.warn(`Command 'programId' not executed: ${msg}`);
		await host.setStateAsync(id, {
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
		host.log.warn(
			`Command 'programId' (${programId}) for ${serial}: ${text}`,
		);
		await host.setStateAsync(id, {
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
	host.log.info(
		`Command 'programId' (${programId}) sent to ${serial} ${weg}${nachher}`,
	);
	await host.setStateAsync(id, {
		val: programId,
		ack: true,
		c: `done ${weg}${nachher}`,
	});

	host.triggerImmediatePoll(dev);
}

async function resolveDeviceType(
	host: CommandHost,
	serial: string,
	dev: CommandDevice,
): Promise<number | null> {
	if (dev.deviceType !== undefined && !Number.isNaN(Number(dev.deviceType))) {
		return Number(dev.deviceType);
	}
	try {
		const st = await host.getStateAsync(`${serial}.info.deviceType`);
		const n =
			st && st.val !== null && st.val !== undefined && st.val !== ''
				? Number(st.val)
				: Number.NaN;
		return Number.isNaN(n) ? null : n;
	} catch {
		return null;
	}
}

/**
 * Handles user commands written to `<adapter>.<instance>.<serial>.control.<command>`.
 */
export async function handleControlStateChange(
	host: CommandHost,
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
			await host.setStateAsync(id, { val: 0, ack: true });
			return;
		}
		if (!host.allowControl) {
			host.log.warn(
				`Command 'programId' not executed: remote control is disabled in adapter settings`,
			);
			await host.setStateAsync(id, {
				val: progId,
				ack: true,
				q: 0x11,
				c: 'not executed: remote control is disabled in adapter settings',
			});
			return;
		}
		const dev = host.findDeviceBySerial(serial);
		if (!dev?.api) {
			host.log.warn(
				`Command 'programId' not executed: appliance ${shortSerial(serial)} not connected`,
			);
			await host.setStateAsync(id, {
				val: progId,
				ack: true,
				q: 0x42,
				c: `not executed: appliance ${shortSerial(serial)} not connected`,
			});
			return;
		}
		const progDevType = await resolveDeviceType(host, serial, dev);
		if (progDevType !== null && HOB_DEVICE_TYPES.has(progDevType)) {
			const reason = `${shortSerial(serial)} is a hob - hobs are never switched remotely`;
			host.log.warn(`Command 'programId' not executed: ${reason}`);
			await host.setStateAsync(id, {
				val: progId,
				ack: true,
				q: 0x11,
				c: `not executed: ${reason}`,
			});
			return;
		}
		await executeProgramSelect(host, id, serial, progId, dev);
		return;
	}

	// If user set false, nothing to execute - acknowledge immediately so it does not stay pending
	if (!state.val) {
		await host.setStateAsync(id, { val: false, ack: true });
		return;
	}

	if (!host.allowControl) {
		await completeCommand(
			host,
			id,
			command,
			'remote control is disabled in adapter settings',
			0x11,
		);
		return;
	}

	const dev = host.findDeviceBySerial(serial);
	if (!dev?.api) {
		await completeCommand(
			host,
			id,
			command,
			`appliance ${shortSerial(serial)} not connected`,
			0x42,
		);
		return;
	}

	const devType = await resolveDeviceType(host, serial, dev);
	if (devType !== null && HOB_DEVICE_TYPES.has(devType)) {
		await completeCommand(
			host,
			id,
			command,
			`${shortSerial(serial)} is a hob - hobs are never switched remotely`,
			0x11,
		);
		return;
	}

	if (command === 'powerOn' || command === 'powerOff') {
		await executePowerSwitch(host, id, serial, command, dev);
		return;
	}

	if (
		(command === 'lightOn' || command === 'lightOff') &&
		supportsHoodDop1(devType ?? dev.deviceType, dev.protocolVersion)
	) {
		const res = await controlHoodDop1(
			dev.api,
			dev.route || '0',
			{ light: command === 'lightOn' },
			{
				log: host.log,
				waitMs: host.waitMs,
				name: dev.name || shortSerial(serial),
			},
		);
		if (res.ok) {
			await host.setStateAsync(id, {
				val: false,
				ack: true,
				c: res.text,
			});
			host.triggerImmediatePoll(dev);
		} else {
			await completeCommand(
				host,
				id,
				command,
				res.text,
				res.status === null ? 0x42 : 0x44,
			);
		}
		return;
	}

	const opcode = CONTROL_OPCODES[command];
	if (opcode === undefined) {
		await completeCommand(
			host,
			id,
			command,
			`unknown control command '${command}'`,
			0x11,
		);
		return;
	}

	try {
		host.log.info(
			`Sending command ${command} (opcode 0x${opcode.toString(16)}) to ${dev.ip} (${serial})`,
		);
		const status = await dev.api.sendActionStatus(dev.route || '0', opcode);
		if (status >= 200 && status < 300) {
			await host.setStateAsync(id, { val: false, ack: true });
			host.triggerImmediatePoll(dev);
		} else {
			await completeCommand(
				host,
				id,
				command,
				formatCommandError(status, serial),
				0x44,
			);
		}
	} catch (err) {
		await completeCommand(
			host,
			id,
			command,
			`${serial} - ${(err as Error).message} (remote control might not be supported by firmware)`,
			0x42,
		);
	}
}
