// Session-wide admission for individual specialist attempts, independent of batch and runner lifetime.
export type AgyMode = "off" | "on" | "only";
export type AgyPermission = "ask" | "deny";

export const DEFAULT_AGY_TIMEOUT_MS = 300_000;

export function validAgyTimeout(ms: number): boolean {
	return ms >= 1_000 && ms <= 3_600_000 && ms % 1_000 === 0;
}

export function formatAgyTimeout(ms: number): string {
	return ms % 60_000 === 0 ? `${ms / 60_000}m` : `${ms / 1_000}s`;
}

interface AgyAttempt {
	readonly timeoutMs: number;
	state: "pending" | "running" | "stopping";
}

// The runner creates a fresh composite signal per external attempt and passes it unchanged
// from admission through consent to launch. Neither the task nor the workspace identifies a run.
const attempts = new WeakMap<AbortSignal, AgyAttempt>();

export function agyAttemptFor(signal: AbortSignal): AgyAttempt | undefined {
	return attempts.get(signal);
}

interface Waiter {
	external: boolean;
	admit(): void;
}

export const ONLY_MESSAGE =
	'AGY only: native specialists are disabled. Use invoke_harness with harnessId: "agy" and an explicit coding task, or ask the user to change modes. Do not substitute AGY for restricted roles.';

export class SpecialistSession {
	private routing: AgyMode = "off";
	private external = new AbortController();
	private permission: AgyPermission = "ask";
	private timeoutMs = DEFAULT_AGY_TIMEOUT_MS;
	private capacity = Infinity;
	private active = 0;
	private exclusive?: AbortSignal;
	private readonly queue = new Set<Waiter>();
	private lifetime = new AbortController();

	get mode(): AgyMode {
		return this.routing;
	}

	set mode(mode: AgyMode) {
		if (mode === this.routing || (this.permission === "deny" && mode !== "off")) return;
		this.routing = mode;
		this.cancelAgy();
	}

	get agyPermission(): AgyPermission {
		return this.permission;
	}

	set agyPermission(permission: AgyPermission) {
		if (permission === this.permission) return;
		this.permission = permission;
		// Denying AGY must not let queued native tasks bypass an existing /agy only restriction.
		if (this.routing === "on") this.routing = "off";
		this.cancelAgy();
	}

	get agyTimeoutMs(): number {
		return this.timeoutMs;
	}

	set agyTimeoutMs(ms: number) {
		if (!validAgyTimeout(ms)) throw new RangeError("Expected whole seconds from 1s to 1h");
		this.timeoutMs = ms;
	}

	get agyStatus(): string {
		if (this.exclusive) {
			const attempt = attempts.get(this.exclusive)!;
			const state = this.exclusive.aborted ? "stopping" : attempt.state;
			return `${state} (limit ${formatAgyTimeout(attempt.timeoutMs)})`;
		}
		for (const waiter of this.queue) if (waiter.external) return "queued";
		return "idle";
	}

	get agySignal(): AbortSignal {
		return this.external.signal;
	}

	cancelAgy(): void {
		const previous = this.external;
		this.external = new AbortController();
		// Deny covers direct and routed requests, including batches captured before a later switch to ask.
		if (this.permission === "deny") this.external.abort();
		previous.abort();
	}

	get signal(): AbortSignal {
		return this.lifetime.signal;
	}

	get externalActive(): boolean {
		return this.exclusive !== undefined;
	}

	get limit(): number {
		return this.capacity;
	}

	set limit(value: number) {
		if (value !== Infinity && (!Number.isInteger(value) || value < 1 || value > 8))
			throw new RangeError("Expected a limit of 1-8");
		this.capacity = value;
		this.drain();
	}

	reset(): void {
		this.lifetime.abort();
		this.lifetime = new AbortController();
		this.permission = "ask";
		this.timeoutMs = DEFAULT_AGY_TIMEOUT_MS;
		this.routing = "off";
		this.cancelAgy();
		// Old workers still own their permits until they actually stop.
		this.limit = Infinity;
	}

	/** FIFO: once an external writer queues, new readers cannot starve it. */
	acquire(harnessId: string, signal: AbortSignal): Promise<(() => void) | undefined> {
		if (signal.aborted || (harnessId === "agy" && this.permission === "deny")) return Promise.resolve(undefined);
		return new Promise((resolve) => {
			const cancel = () => {
				this.queue.delete(waiter);
				resolve(undefined);
				this.drain();
			};
			const waiter: Waiter = {
				external: harnessId === "agy",
				admit: () => {
					signal.removeEventListener("abort", cancel);
					this.active++;
					if (waiter.external) {
						this.exclusive = signal;
						attempts.set(signal, { timeoutMs: this.timeoutMs, state: "pending" });
					}
					resolve(() => {
						this.active--;
						if (waiter.external) {
							attempts.delete(signal);
							this.exclusive = undefined;
						}
						this.drain();
					});
				},
			};
			signal.addEventListener("abort", cancel, { once: true });
			this.queue.add(waiter);
			this.drain();
		});
	}

	private drain(): void {
		for (const waiter of this.queue) {
			if (this.exclusive || this.active >= this.capacity || (waiter.external && this.active)) break;
			this.queue.delete(waiter);
			waiter.admit();
		}
	}
}
