/** Zero-cost provider health tracker and automatic model/provider failover for Lyra. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { HarnessModelTier } from "./types.ts";

const DEFAULT_COOLDOWN_MS = 90_000;
const FAST_MODEL_NAME_RE = /(?:^|[-_./])(haiku|flash|mini|nano|lite)(?:$|[-_./])/i;

export type ProviderHealthState =
	| { kind: "healthy"; remainingRequests?: number; remainingTokens?: number; updatedAt: number }
	| { kind: "cooldown"; untilMs: number; reason: string; updatedAt: number }
	| { kind: "exhausted"; sinceMs: number; reason: string; updatedAt: number };

export type ProviderFailureClass =
	| { kind: "none" }
	| { kind: "cooldown"; retryAfterMs: number; reason: string }
	| { kind: "exhausted"; reason: string };

const EXHAUSTED_PATTERNS: readonly RegExp[] = [
	/insufficient[_\s-]?quota/i,
	/quota\s+exceeded/i,
	/exceeded\s+(?:your\s+)?(?:current\s+)?quota/i,
	/credit\s+balance\s+(?:is\s+)?too\s+low/i,
	/out\s+of\s+(?:credits?|tokens?)/i,
	/billing[_\s-]?(?:hard[_\s-]?limit|not[_\s-]?active|error)/i,
	/payment\s+required/i,
];

const COOLDOWN_PATTERNS: readonly RegExp[] = [
	/\b429\b/,
	/\b529\b/,
	/rate[_\s-]?limit/i,
	/too\s+many\s+requests/i,
	/overloaded/i,
	/temporarily\s+unavailable/i,
	/capacity/i,
];

function parseRetryAfterMs(headers: Record<string, string> | undefined, errorMessage?: string): number {
	if (headers) {
		for (const [k, v] of Object.entries(headers)) {
			if (k.toLowerCase() === "retry-after" && v) {
				const seconds = Number(v.trim());
				if (Number.isFinite(seconds) && seconds > 0) {
					return Math.min(seconds * 1000, 15 * 60 * 1000);
				}
				const dateMs = Date.parse(v);
				if (Number.isFinite(dateMs) && dateMs > Date.now()) {
					return Math.min(dateMs - Date.now(), 15 * 60 * 1000);
				}
			}
		}
	}
	if (errorMessage) {
		const secMatch = /retry\s*(?:after|in)\s*(\d+)\s*s/i.exec(errorMessage);
		if (secMatch?.[1]) {
			const seconds = Number(secMatch[1]);
			if (Number.isFinite(seconds) && seconds > 0) {
				return Math.min(seconds * 1000, 15 * 60 * 1000);
			}
		}
	}
	return DEFAULT_COOLDOWN_MS;
}

function parseOptionalIntHeader(headers: Record<string, string>, names: readonly string[]): number | undefined {
	for (const [k, v] of Object.entries(headers)) {
		const lower = k.toLowerCase();
		if (names.includes(lower)) {
			const parsed = Number(v.trim());
			if (Number.isFinite(parsed) && parsed >= 0) return parsed;
		}
	}
	return undefined;
}

/** Classify a provider HTTP status or error message into cooldown, exhausted, or none. */
export function classifyProviderError(
	errorMessage: string | undefined,
	status?: number,
	headers?: Record<string, string>,
): ProviderFailureClass {
	const msg = errorMessage ?? "";
	if (status === 402 || EXHAUSTED_PATTERNS.some((rx) => rx.test(msg))) {
		return { kind: "exhausted", reason: msg.trim() || `HTTP ${status ?? 402} quota exhausted` };
	}
	if (status === 429 || status === 529 || COOLDOWN_PATTERNS.some((rx) => rx.test(msg))) {
		return {
			kind: "cooldown",
			retryAfterMs: parseRetryAfterMs(headers, msg),
			reason: msg.trim() || `HTTP ${status ?? 429} rate limited`,
		};
	}
	return { kind: "none" };
}

/** In-memory per-provider health tracker fed passively by response headers and turn errors. */
export class ProviderHealthTracker {
	private readonly states = new Map<string, ProviderHealthState>();

	/** Record an HTTP provider response (status + headers) without making any extra requests. */
	recordResponse(provider: string, status: number, headers: Record<string, string>, now = Date.now()): void {
		const remainingRequests = parseOptionalIntHeader(headers, [
			"x-ratelimit-remaining-requests",
			"anthropic-ratelimit-requests-remaining",
		]);
		const remainingTokens = parseOptionalIntHeader(headers, [
			"x-ratelimit-remaining-tokens",
			"anthropic-ratelimit-tokens-remaining",
		]);

		const failure = classifyProviderError(undefined, status, headers);
		if (failure.kind === "exhausted") {
			this.states.set(provider, { kind: "exhausted", sinceMs: now, reason: failure.reason, updatedAt: now });
			return;
		}
		if (failure.kind === "cooldown") {
			this.states.set(provider, {
				kind: "cooldown",
				untilMs: now + failure.retryAfterMs,
				reason: failure.reason,
				updatedAt: now,
			});
			return;
		}

		if (status >= 200 && status < 300) {
			this.states.set(provider, {
				kind: "healthy",
				...(remainingRequests !== undefined ? { remainingRequests } : {}),
				...(remainingTokens !== undefined ? { remainingTokens } : {}),
				updatedAt: now,
			});
		}
	}

	/** Record an assistant error message for a provider and return its classified failure state. */
	recordError(provider: string, errorMessage: string, now = Date.now()): ProviderFailureClass {
		const failure = classifyProviderError(errorMessage);
		if (failure.kind === "exhausted") {
			this.states.set(provider, { kind: "exhausted", sinceMs: now, reason: failure.reason, updatedAt: now });
		} else if (failure.kind === "cooldown") {
			this.states.set(provider, {
				kind: "cooldown",
				untilMs: now + failure.retryAfterMs,
				reason: failure.reason,
				updatedAt: now,
			});
		}
		return failure;
	}

	/** Mark a provider healthy again (for example after manual `/login` or reset). */
	markHealthy(provider: string, now = Date.now()): void {
		this.states.set(provider, { kind: "healthy", updatedAt: now });
	}

	/** Return the current state of a provider, expiring elapsed cooldowns automatically. */
	getState(provider: string, now = Date.now()): ProviderHealthState {
		const existing = this.states.get(provider);
		if (!existing) {
			return { kind: "healthy", updatedAt: now };
		}
		if (existing.kind === "cooldown" && now >= existing.untilMs) {
			const recovered: ProviderHealthState = { kind: "healthy", updatedAt: now };
			this.states.set(provider, recovered);
			return recovered;
		}
		return existing;
	}

	/** Return true if the provider is currently healthy and eligible for requests. */
	isAvailable(provider: string, now = Date.now()): boolean {
		return this.getState(provider, now).kind === "healthy";
	}
}

/** Load optional fallback model IDs from `LYRA_FALLBACK_MODELS` or `<agentDir>/failover.json`. */
export function loadConfiguredFallbackModels(agentDir = getAgentDir()): string[] {
	const envVal = process.env.LYRA_FALLBACK_MODELS;
	if (envVal?.trim()) {
		return envVal
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
	}
	const filePath = join(agentDir, "failover.json");
	if (!existsSync(filePath)) return [];
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
		if (Array.isArray(parsed)) {
			return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
		}
		if (parsed && typeof parsed === "object" && Array.isArray((parsed as { models?: unknown }).models)) {
			return (parsed as { models: unknown[] }).models
				.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
				.map((x) => x.trim());
		}
	} catch {
		// Ignore malformed optional failover config.
	}
	return [];
}

function findModelBySpec(available: readonly Model<Api>[], spec: string): Model<Api> | undefined {
	const slash = spec.indexOf("/");
	if (slash > 0) {
		const provider = spec.slice(0, slash);
		const id = spec.slice(slash + 1);
		return available.find((m) => m.provider === provider && m.id === id);
	}
	return available.find((m) => m.id === spec);
}

export interface ResolveFailoverOptions {
	failedModel: Model<Api>;
	availableModels: readonly Model<Api>[];
	health: ProviderHealthTracker;
	configuredFallbacks?: readonly string[];
	preferredTier?: HarnessModelTier;
	now?: number;
}

/**
 * Pick the next healthy fallback model from a different provider when `failedModel` hits rate-limit or quota exhaustion.
 * Respects configured fallback order first, then auto-picks a healthy model from another authenticated provider.
 */
export function resolveFailoverModel(options: ResolveFailoverOptions): Model<Api> | undefined {
	const { failedModel, availableModels, health, configuredFallbacks = [], preferredTier, now = Date.now() } = options;

	// 1. Try explicit configured fallbacks first.
	for (const spec of configuredFallbacks) {
		const match = findModelBySpec(availableModels, spec);
		if (!match) continue;
		if (match.provider === failedModel.provider && match.id === failedModel.id) continue;
		if (!health.isAvailable(match.provider, now)) continue;
		return match;
	}

	// 2. Auto-pick a healthy model from another authenticated provider matching the requested tier.
	const candidates = availableModels.filter(
		(m) => m.provider !== failedModel.provider && health.isAvailable(m.provider, now),
	);
	if (candidates.length === 0) return undefined;

	const wantFast = preferredTier === "fast" || FAST_MODEL_NAME_RE.test(failedModel.id);
	const tierMatches = candidates.filter((m) => FAST_MODEL_NAME_RE.test(m.id) === wantFast);
	const pool = tierMatches.length > 0 ? tierMatches : candidates;

	// Prefer higher-capability models for deep/balanced, cheaper fast models for fast tier.
	const sorted = [...pool].sort((a, b) => (wantFast ? a.cost.input - b.cost.input : b.cost.input - a.cost.input));
	return sorted[0];
}

function formatRemainingDuration(ms: number): string {
	const totalSec = Math.max(1, Math.ceil(ms / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
}

/** Format a human-readable `/providers` health & failover report. */
export function formatProviderHealthSummary(
	availableModels: readonly Model<Api>[],
	health: ProviderHealthTracker,
	activeModel: Model<Api> | undefined,
	configuredFallbacks: readonly string[],
	now = Date.now(),
): string {
	const byProvider = new Map<string, number>();
	for (const m of availableModels) {
		byProvider.set(m.provider, (byProvider.get(m.provider) ?? 0) + 1);
	}

	if (byProvider.size === 0) {
		return "No authenticated providers found. Run /login to connect an AI provider.";
	}

	const lines: string[] = ["Providers & Failover Status:"];
	for (const [provider, count] of byProvider.entries()) {
		const state = health.getState(provider, now);
		const isActive = activeModel?.provider === provider ? " (active)" : "";
		let statusText: string;
		switch (state.kind) {
			case "healthy": {
				const extra: string[] = [];
				if (state.remainingRequests !== undefined) extra.push(`req:${state.remainingRequests}`);
				if (state.remainingTokens !== undefined) extra.push(`tok:${state.remainingTokens}`);
				statusText = extra.length > 0 ? `ok (${extra.join(", ")})` : "ok";
				break;
			}
			case "cooldown":
				statusText = `cooldown ${formatRemainingDuration(state.untilMs - now)} (${state.reason})`;
				break;
			case "exhausted":
				statusText = `exhausted (${state.reason})`;
				break;
		}
		lines.push(`- ${provider}${isActive}: ${statusText} [${count} models]`);
	}

	if (configuredFallbacks.length > 0) {
		lines.push(`Fallback order: ${configuredFallbacks.join(" -> ")}`);
	} else {
		lines.push("Fallback order: automatic (next healthy authenticated provider)");
	}

	return lines.join("\n");
}
