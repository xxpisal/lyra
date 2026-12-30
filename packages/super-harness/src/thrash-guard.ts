// Deterministic thrash circuit-breaker: stops zero-progress error loops and excessive repeated reads.

export interface ThrashGuardOptions {
	/** Maximum identical tool errors before tripping (default: 3). */
	maxRepeatedErrors?: number;
	/** Maximum repeated reads of the same file path before tripping (default: 5). */
	maxRepeatedReads?: number;
}

export type ThrashVerdict =
	| { tripped: false }
	| { tripped: true; kind: "repeated_error" | "repeated_read"; count: number; detail: string };

/** Normalize volatile numbers/timestamps/paths so equivalent errors group together. */
function normalizeErrorSignature(toolName: string, text: string): string {
	const cleaned = text
		.trim()
		.slice(0, 240)
		.replace(/\b\d+ms\b/g, "<ms>")
		.replace(/0x[0-9a-f]+/gi, "<hex>")
		.replace(/\s+/g, " ");
	return `${toolName}:${cleaned}`;
}

/** Tracks per-worker tool patterns to stop zero-progress loops before burning token budget. */
export class ThrashDetector {
	private readonly maxRepeatedErrors: number;
	private readonly maxRepeatedReads: number;
	private readonly errorCounts = new Map<string, number>();
	private readonly readCounts = new Map<string, number>();

	constructor(options: ThrashGuardOptions = {}) {
		this.maxRepeatedErrors = Math.max(2, options.maxRepeatedErrors ?? 3);
		this.maxRepeatedReads = Math.max(2, options.maxRepeatedReads ?? 5);
	}

	/** Record a tool call (for repeated read tracking) and return whether the breaker tripped. */
	recordCall(toolName: string, input: Record<string, unknown>): ThrashVerdict {
		if (toolName !== "read") return { tripped: false };
		const path = typeof input.path === "string" ? input.path.trim() : "";
		if (!path) return { tripped: false };
		const key = `${path}:${String(input.offset ?? "")}:${String(input.limit ?? "")}`;
		const next = (this.readCounts.get(key) ?? 0) + 1;
		this.readCounts.set(key, next);
		if (next >= this.maxRepeatedReads) {
			return {
				tripped: true,
				kind: "repeated_read",
				count: next,
				detail: `Thrash circuit-breaker: read "${path}" ${next} times with identical slice. Summarize findings or change strategy.`,
			};
		}
		return { tripped: false };
	}

	/** Record a tool result error and return whether identical errors repeated too many times. */
	recordResult(toolName: string, isError: boolean, text: string): ThrashVerdict {
		if (!isError) return { tripped: false };
		const sig = normalizeErrorSignature(toolName, text);
		const next = (this.errorCounts.get(sig) ?? 0) + 1;
		this.errorCounts.set(sig, next);
		if (next >= this.maxRepeatedErrors) {
			return {
				tripped: true,
				kind: "repeated_error",
				count: next,
				detail: `Thrash circuit-breaker: "${toolName}" failed identically ${next} times. Pause, diagnose root cause, or hand off.`,
			};
		}
		return { tripped: false };
	}

	reset(): void {
		this.errorCounts.clear();
		this.readCounts.clear();
	}
}
