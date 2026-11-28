/**
 * Concurrency slots and provider back-off.
 *
 * Every ask starts a child process, so a run and a session each keep a fixed number of asks in
 * flight. `createSlots` is that limit: a pool with no owner of its own, which the driver fills once
 * with the run's `maxConcurrency` and once with the session's `maxConcurrentSubagentsPerSession`. Nothing but an
 * ask ever waits for a slot.
 *
 * A transient provider error makes the driver wait before it starts the ask again: `createBackoff`
 * lengths that wait, and `createAdaptiveLimit` halves the slots for a minute, so a provider that is
 * rate-limiting is asked for less rather than nothing.
 *
 * No timer is hidden here. The back-off takes the function that sleeps and the adaptive limit takes
 * the clock, so a test passes its own and never waits.
 */

/** The first delay of a back-off, in ms. */
const BASE_DELAY_MS = 2_000;

/** The longest delay of a back-off, in ms. */
const MAX_DELAY_MS = 60_000;

/** The attempt after which the delay no longer grows; the exponent stays small enough to double. */
const LAST_GROWING_ATTEMPT = 16;

/** How long a penalty on the adaptive limit lasts, in ms. */
const PENALTY_MS = 60_000;

/** The message of the error a wait rejects with when its signal carries no reason. */
const ABORTED = "The wait was aborted.";

/** What a signal that aborted stands for: its reason when it has one, an error saying so otherwise. */
function aborted(signal: AbortSignal | undefined): unknown {
	return signal?.reason ?? new Error(ABORTED);
}

/** Throws when `limit` is not a whole number of at least 1. */
function assertLimit(limit: number): void {
	if (!Number.isInteger(limit) || limit < 1) {
		throw new RangeError(`A number of slots must be a whole number of at least 1; ${limit} was given.`);
	}
}

/** A pool of slots: what `createSlots` returns. */
export interface Slots {
	/**
	 * Takes a slot and resolves with the function that gives it back, which is safe to call more than
	 * once. A slot that is free is taken at once; otherwise the ask waits until one is given back or
	 * the limit is raised. While it waits, an aborted `signal` rejects with the signal's reason.
	 *
	 * `owner` names the run the ask belongs to when several runs share the pool. When a slot is given
	 * back, the waiting ask of the run with the fewest asks running is admitted first, so the wide
	 * fan-out of one run cannot starve a small one. Asks that name no owner are admitted in the order
	 * they came.
	 */
	acquire(signal?: AbortSignal, owner?: string): Promise<() => void>;
	/** Sets the limit. A higher one admits waiting asks at once; a lower one takes effect as slots are given back, never by ending an ask. */
	setLimit(limit: number): void;
	/** The limit as it was last set. */
	limit(): number;
	/** Slots taken and not yet given back, which can be more than the limit after the limit was lowered. */
	inUse(): number;
	/** Asks waiting for a slot. */
	pending(): number;
}

/** One ask waiting for a slot. */
interface Waiter {
	owner: string | undefined;
	signal: AbortSignal | undefined;
	resolve: (release: () => void) => void;
	reject: (error: unknown) => void;
	onAbort: () => void;
}

/**
 * Makes a pool of `limit` slots.
 *
 * @throws A `RangeError` when `limit` is not a whole number of at least 1.
 */
export function createSlots(limit: number): Slots {
	assertLimit(limit);
	let capacity = limit;
	let taken = 0;
	/** Slots held per owner. */
	const held = new Map<string, number>();
	const waiters: Waiter[] = [];

	const running = (owner: string | undefined): number => (owner === undefined ? 0 : (held.get(owner) ?? 0));

	/** Gives a slot back to the pool; the second call of the same function does nothing. */
	const releaser = (owner: string | undefined): (() => void) => {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			taken--;
			const count = running(owner);
			if (owner !== undefined) {
				if (count <= 1) held.delete(owner);
				else held.set(owner, count - 1);
			}
			admit();
		};
	};

	function take(waiter: Waiter): void {
		const index = waiters.indexOf(waiter);
		if (index !== -1) waiters.splice(index, 1);
		waiter.signal?.removeEventListener("abort", waiter.onAbort);
		taken++;
		if (waiter.owner !== undefined) held.set(waiter.owner, running(waiter.owner) + 1);
		waiter.resolve(releaser(waiter.owner));
	}

	/** Fills every free slot, each time with the waiting ask of the run that has the fewest running. */
	function admit(): void {
		while (taken < capacity && waiters.length > 0) {
			const first = waiters[0];
			if (first === undefined) return;
			let next = first;
			for (const waiter of waiters) {
				if (running(waiter.owner) < running(next.owner)) next = waiter;
			}
			take(next);
		}
	}

	return {
		acquire(signal, owner) {
			if (signal?.aborted) return Promise.reject(aborted(signal));
			if (taken < capacity) {
				taken++;
				if (owner !== undefined) held.set(owner, running(owner) + 1);
				return Promise.resolve(releaser(owner));
			}
			return new Promise<() => void>((resolve, reject) => {
				const drop = (): void => {
					const index = waiters.indexOf(waiter);
					if (index !== -1) waiters.splice(index, 1);
					reject(aborted(signal));
				};
				const waiter: Waiter = { owner, signal, resolve, reject, onAbort: drop };
				waiters.push(waiter);
				signal?.addEventListener("abort", drop, { once: true });
			});
		},
		setLimit(next) {
			assertLimit(next);
			capacity = next;
			admit();
		},
		limit: () => capacity,
		inUse: () => taken,
		pending: () => waiters.length,
	};
}

/** What changes between two runs of a back-off: where the jitter comes from and how time passes. */
export interface BackoffOptions {
	/** A number from 0 inclusive to 1 exclusive; `Math.random` by default. */
	random?: () => number;
	/** Waits for `ms` and rejects when `signal` aborts; a timer by default. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** A back-off between the attempts of one ask: what `createBackoff` returns. */
export interface Backoff {
	/** Waits for the next delay and resolves with how long it waited in ms; rejects when `signal` aborts. */
	wait(signal?: AbortSignal): Promise<number>;
	/** The delay the next `wait` would use, in ms with its jitter; neither waits nor counts an attempt. */
	delayMs(): number;
	/** Forgets every attempt counted so far, as an attempt that succeeded does. */
	reset(): void;
	/** Attempts counted so far. */
	attempts(): number;
}

/** Waits with a timer; rejects when `signal` aborts, with the signal's reason. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(aborted(signal));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(aborted(signal));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Makes a back-off whose delay is `2 s * 2^n`, where `n` counts the attempts so far, up to 60 s.
 * Each delay is jittered to anywhere between half of that and all of it, so the asks that failed
 * together do not retry together.
 */
export function createBackoff(options: BackoffOptions = {}): Backoff {
	const random = options.random ?? Math.random;
	const pause = options.sleep ?? sleep;
	let attempts = 0;

	const delayMs = (): number => {
		const full = Math.min(BASE_DELAY_MS * 2 ** attempts, MAX_DELAY_MS);
		const fraction = Math.min(Math.max(random(), 0), 1 - Number.EPSILON);
		return Math.floor(full / 2 + (full / 2) * fraction);
	};

	// Plain functions rather than methods, so that a caller may take one out of the object.
	return {
		async wait(signal) {
			const delay = delayMs();
			await pause(delay, signal);
			attempts = Math.min(attempts + 1, LAST_GROWING_ATTEMPT);
			return delay;
		},
		delayMs,
		reset() {
			attempts = 0;
		},
		attempts: () => attempts,
	};
}

/** What an adaptive limit reads besides its configured value: the clock and the length of a penalty. */
export interface AdaptiveLimitOptions {
	/** Milliseconds since the epoch; `Date.now` by default. */
	now?: () => number;
	/** How long a penalty lasts, in ms; one minute by default. */
	penaltyMs?: number;
}

/** The limit of a pool that gives way after a provider error: what `createAdaptiveLimit` returns. */
export interface AdaptiveLimit {
	/** The limit in force: half the configured one during a penalty, and never below 1. */
	current(): number;
	/** Starts a penalty, or makes one under way last this much longer from now. */
	penalize(): void;
	/** Ends a penalty at once, before its time is over. */
	restore(): void;
	/** Sets the limit a penalty halves. */
	setLimit(limit: number): void;
}

/**
 * Makes a limit that halves for a minute after each provider error, never below 1, and returns to
 * its configured value once the minute is over. A driver asks `current()` whenever it hands the
 * limit to a pool.
 *
 * @throws A `RangeError` when `limit` is not a whole number of at least 1.
 */
export function createAdaptiveLimit(limit: number, options: AdaptiveLimitOptions = {}): AdaptiveLimit {
	assertLimit(limit);
	const now = options.now ?? Date.now;
	const penaltyMs = options.penaltyMs ?? PENALTY_MS;
	let configured = limit;
	let penalizedUntil: number | undefined;
	return {
		current() {
			if (penalizedUntil === undefined) return configured;
			// The penalty ends when the clock has passed it, whenever `current` is asked next.
			if (now() >= penalizedUntil) {
				penalizedUntil = undefined;
				return configured;
			}
			return Math.max(1, Math.floor(configured / 2));
		},
		penalize() {
			penalizedUntil = now() + penaltyMs;
		},
		restore() {
			penalizedUntil = undefined;
		},
		setLimit(next) {
			assertLimit(next);
			configured = next;
		},
	};
}
