// Session-wide admission for individual specialist attempts, independent of batch and runner lifetime.
export type AgyMode = "off" | "on" | "only";

interface Waiter {
	external: boolean;
	admit(): void;
}

export const ONLY_MESSAGE =
	'AGY only: native specialists are disabled. Use invoke_harness with harnessId: "agy" and an explicit coding task, or ask the user to change modes. Do not substitute AGY for restricted roles.';

export class SpecialistSession {
	private routing: AgyMode = "off";
	private external = new AbortController();

	get mode(): AgyMode {
		return this.routing;
	}

	set mode(mode: AgyMode) {
		if (mode !== this.routing) this.cancelAgy();
		this.routing = mode;
	}

	get agySignal(): AbortSignal {
		return this.external.signal;
	}

	cancelAgy(): void {
		this.external.abort();
		this.external = new AbortController();
	}
	private capacity = Infinity;
	private active = 0;
	private exclusive = false;
	private readonly queue = new Set<Waiter>();
	private lifetime = new AbortController();

	get signal(): AbortSignal {
		return this.lifetime.signal;
	}

	get externalActive(): boolean {
		return this.exclusive;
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
		this.cancelAgy();
		this.routing = "off";
		// Old workers still own their permits until they actually stop.
		this.limit = Infinity;
	}

	/** FIFO: once an external writer queues, new readers cannot starve it. */
	acquire(harnessId: string, signal: AbortSignal): Promise<(() => void) | undefined> {
		if (signal.aborted) return Promise.resolve(undefined);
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
					this.exclusive = waiter.external;
					resolve(() => {
						this.active--;
						this.exclusive = false;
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
