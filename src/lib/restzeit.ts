/**
 * Remaining time estimation for appliances whose /State freezes RemainingTime.
 *
 * Some appliances (e.g. dryer TE100CWP) report RemainingTime and ElapsedTime [0, 0]
 * once at programme start and never decrement RemainingTime in /State afterwards,
 * while the appliance display and app count down normally.
 *
 * When a running programme (Status 5) reports RemainingTime > 0 and ElapsedTime === 0
 * unchanged for at least MIN_POLLS further polls and at least THRESHOLD_MS (3 min)
 * of active runtime, the adapter counts down from the clock:
 * - Remaining time = initial remaining - elapsed minutes (clamped at 0).
 * - Elapsed time = elapsed minutes.
 * - Pauses (Status 6 or 9) freeze the counter without discarding it.
 * - Any new value pair from the appliance or non-running status ends estimation immediately.
 * - Appliances that count down normally are never estimated.
 */

/** Running status – only here does programme runtime advance. */
export const STATUS_RUNNING = 5;

/** Paused / interrupted statuses: pause estimation without resetting it. */
export const STATUS_PAUSED = new Set([6, 9]);

/** Minimum active runtime with unchanged start values before estimating (3 min). */
export const THRESHOLD_MS = 3 * 60_000;

/** Minimum additional poll responses with unchanged values before estimating. */
export const MIN_POLLS = 2;

export interface RemainingEstimateMemory {
	rest: number;
	elapsed: number;
	lastTs: number;
	observedMs: number;
	polls: number;
	runningMs: number;
	lastRunning: boolean;
	isInitial: boolean;
	estimated: boolean;
}

export interface RemainingEstimateInput {
	now: number;
	status: number | null | undefined;
	remaining: number | null | undefined;
	elapsed: number | null | undefined;
	startTs?: number | null;
	continuing?: boolean;
	wasEstimated?: boolean;
	storedElapsed?: number | null;
}

export interface RemainingEstimateResult {
	memory: RemainingEstimateMemory | null;
	estimated: boolean;
	switched?: boolean;
	remaining?: number;
	elapsed?: number;
}

/**
 * Convert minutes to [hours, minutes] tuple matching /State format.
 */
export function minutesToTuple(min: number): [number, number] {
	const m = Math.max(0, Math.floor(Number(min) || 0));
	return [Math.floor(m / 60), m % 60];
}

function buildResult(
	memory: RemainingEstimateMemory,
	switched: boolean,
): RemainingEstimateResult {
	const elapsedMin = Math.floor(memory.runningMs / 60_000);
	return {
		memory,
		estimated: true,
		switched,
		remaining: Math.max(0, memory.rest - elapsedMin),
		elapsed: memory.elapsed + elapsedMin,
	};
}

/**
 * Compute one step of the remaining-time estimation state machine.
 */
export function stepRemainingEstimate(
	memory: RemainingEstimateMemory | null,
	input: RemainingEstimateInput,
): RemainingEstimateResult {
	const {
		now,
		status,
		remaining,
		elapsed,
		startTs,
		continuing,
		wasEstimated,
		storedElapsed,
	} = input;

	const running = status === STATUS_RUNNING;
	if (!running && (status == null || !STATUS_PAUSED.has(status))) {
		return { memory: null, estimated: false };
	}

	const r = Number(remaining);
	const v = elapsed == null ? 0 : Number(elapsed);
	if (remaining == null || !Number.isFinite(r) || !Number.isFinite(v)) {
		return { memory: null, estimated: false };
	}

	if (!memory || memory.rest !== r || memory.elapsed !== v) {
		// First observation of the run or the appliance counts down on its own.
		// Only the initial pair (elapsed === 0, remaining > 0) can be frozen.
		const isInitial = !memory && v === 0 && r > 0;
		const base: RemainingEstimateMemory = {
			rest: r,
			elapsed: v,
			lastTs: now,
			observedMs: 0,
			polls: 0,
			runningMs: 0,
			lastRunning: running,
			isInitial,
			estimated: false,
		};

		if (isInitial && continuing) {
			const stored = Number(storedElapsed);
			if (
				wasEstimated &&
				storedElapsed != null &&
				Number.isFinite(stored) &&
				stored >= 0
			) {
				// Resume seamlessly after an adapter restart while estimating
				base.runningMs = stored * 60_000;
				base.estimated = true;
			} else if (
				startTs != null &&
				startTs > 0 &&
				startTs <= now &&
				now - startTs <= r * 60_000
			) {
				base.runningMs = now - startTs;
			}
		}

		if (!base.estimated) {
			return { memory: base, estimated: false };
		}
		return buildResult(base, false);
	}

	// Same value pair as before
	const dt = Math.max(0, now - memory.lastTs);
	const next: RemainingEstimateMemory = {
		...memory,
		lastTs: now,
		lastRunning: running,
	};
	if (memory.lastRunning) {
		next.runningMs += dt;
		next.observedMs += dt;
	}
	if (running) {
		next.polls++;
	}

	let switched = false;
	if (
		!next.estimated &&
		next.isInitial &&
		running &&
		next.polls >= MIN_POLLS &&
		next.observedMs >= THRESHOLD_MS
	) {
		next.estimated = true;
		switched = true;
	}

	if (!next.estimated) {
		return { memory: next, estimated: false };
	}
	return buildResult(next, switched);
}

/**
 * Adjust progress percentage when remaining time is estimated:
 * if estimated remaining hits 0 while the programme is still running/paused,
 * keep progress at 99% ("almost finished") instead of dropping to 0.
 */
export function adjustEstimatedProgress(
	percent: number,
	estimated: boolean,
	status: number | null | undefined,
	remaining: number | null | undefined,
): number {
	if (
		estimated &&
		(status === STATUS_RUNNING || status === 6) &&
		!(Number(remaining) > 0)
	) {
		return 99;
	}
	return percent;
}
