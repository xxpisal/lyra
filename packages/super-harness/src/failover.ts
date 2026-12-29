/** Passive provider health and explicit session fallback policy. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Api, getSupportedThinkingLevels, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isFastFallbackDisabled } from "./factory.ts";

export type ProviderHealthState =
	| { kind: "healthy"; remainingRequests?: number; remainingTokens?: number; updatedAt: number }
	| { kind: "cooldown"; untilMs: number; reason: string; updatedAt: number; modelId?: string }
	| { kind: "exhausted"; sinceMs: number; reason: string; updatedAt: number };

export type ProviderFailureClass =
	| { kind: "none" }
	| { kind: "cooldown"; retryAfterMs: number; reason: "rate limit" | "transient" }
	| { kind: "exhausted"; reason: "quota" };

const HARD_QUOTA =
	/insufficient[_ -]?quota|credit balance (?:is )?too low|out of (?:credits?|budget)|billing[_ -]?(?:hard[_ -]?limit|not[_ -]?active|error)|payment required|usage_not_included|(?:Go|Free)UsageLimitError/i;
const AMBIGUOUS_QUOTA =
	/quota[_ -]?exceeded|exceeded (?:your )?(?:current )?quota|usage[_ -]limit[_ -](?:reached|exceeded)|(?:hit|reached) (?:your )?(?:ChatGPT )?usage limit/i;
const RATE = /rate[_ -]?limit|too many requests|throttling|per (?:minute|second)|\b[rt]pm\b/i;
const TRANSIENT =
	/overloaded|temporarily unavailable|at capacity|server[_ -]?(?:busy|error)|timeout|timed out|fetch failed|network error|socket hang up|\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED)\b/i;
const PERMANENT =
	/unauthori[sz]ed|forbidden|invalid[_ -]?(?:api[_ -]?key|request|token)|permission denied|context[_ -]?(?:length|window|limit|overflow)|too many tokens|abort|cancel|\brefus(?:al|ed)|safety|content[_ -]?(?:filter|policy)|moderation|policy violation/i;
// Auth and storage errors may wrap a retryable cause (e.g. OAuth refresh failed: fetch failed).
const AUTH =
	/\bo?auth(?:\b|_)|authentication|authori[sz]ation|credential|(?:no|missing) api key|token[_ -](?:refresh|expired)|refresh[_ -]token|account (?:refresh|changed|unavailable)|invalid codex|extract accountId/i;
const STORAGE =
	/\bstorage\b|account (?:directory|lock)|lyra-accounts|lock file|\b(?:EACCES|EPERM|ENOSPC|ELOCKED|ECOMPROMISED)\b/i;
const POOL_PAUSED = "Codex account paused";
// Cover a weekly Codex reset without letting a bogus remote date disable routing indefinitely.
const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60_000;

function messageStatus(message: string): number | undefined {
	// Accept HTTP labels and SDK status lines, not counts, durations or ISO date components.
	const match =
		/\b(?:HTTP(?:\/\d(?:\.\d+)?)?(?: error)?|status(?: code)?)[ :=]+([45]\d\d)\b/i.exec(message) ??
		/\berror \(([45]\d\d)\):/i.exec(message) ??
		/^\s*(401|403)\b/.exec(message) ??
		/^\s*([45]\d\d)(?=\s*(?:$|:|\{|status code\b|bad request\b|not found\b|bad gateway\b|service unavailable\b|gateway timeout\b|internal server error\b))/i.exec(
			message,
		);
	return match ? Number(match[1]) : undefined;
}

function denied(status?: number): boolean {
	return status !== undefined && status >= 400 && status < 500 && ![402, 408, 429].includes(status);
}

/** Explicit denials are never grounds to repeat a request, even if a status also looks transient. */
export function permanentFailure(message: string, status?: number): boolean {
	return (
		PERMANENT.test(message) ||
		AUTH.test(message) ||
		STORAGE.test(message) ||
		denied(status) ||
		denied(messageStatus(message))
	);
}

function retryDelay(headers: Record<string, string> | undefined, message: string, now: number): number {
	let delay = 0;
	for (const [key, value] of Object.entries(headers ?? {})) {
		const name = key.toLowerCase();
		if (name !== "retry-after" && name !== "retry-after-ms") continue;
		let ms = Number(value);
		if (name === "retry-after") ms = Number.isFinite(ms) ? ms * 1000 : Date.parse(value) - now;
		if (Number.isFinite(ms)) delay = Math.max(delay, ms);
	}
	const seconds =
		/(?:retry[ -]?(?:after|in)|try again in|resets? in)[:\s]*~?(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?\b/i.exec(message);
	if (seconds) delay = Math.max(delay, Number(seconds[1]) * 1000);
	// Pi's friendly ChatGPT message rounds the remaining minutes (including to zero).
	const minutes = /\b(?:in|after)\s+~?(\d+)\s*min(?:ute)?s?\b/i.exec(message);
	if (minutes) delay = Math.max(delay, Math.max(1, Number(minutes[1])) * 60_000);
	return delay;
}

/** Keep only normalized reasons: provider error text may contain private request data. */
export function classifyProviderError(
	errorMessage: string | undefined,
	status?: number,
	headers?: Record<string, string>,
	now = Date.now(),
): ProviderFailureClass {
	const msg = errorMessage ?? "";
	if (permanentFailure(msg, status)) return { kind: "none" };
	const delay = retryDelay(headers, msg, now);
	// The pool consumes the 429 before onResponse. Only the full pause message from ProviderAccounts.choose
	// with a future ISO reset permits fallback, even inside a generic quota error.
	if (msg.includes(POOL_PAUSED)) {
		const iso = /Codex account paused\. Earliest reset: (\S+)\. Review prior tool effects before continuing\./.exec(
			msg,
		)?.[1];
		const reset = iso ? Date.parse(iso) : NaN;
		if (!(reset > now) || new Date(reset).toISOString() !== iso) return { kind: "none" };
		return {
			kind: "cooldown",
			reason: "rate limit",
			retryAfterMs: Math.min(Math.max(delay, reset - now), MAX_COOLDOWN_MS),
		};
	}
	const code = status && status >= 400 ? status : messageStatus(msg);
	const timedUsage = delay > 0 && /usage[_ -]limit/i.test(msg);
	if (
		code === 402 ||
		HARD_QUOTA.test(msg) ||
		(!timedUsage && AMBIGUOUS_QUOTA.test(msg) && !/per (?:minute|second)|\b[rt]pm\b/i.test(msg))
	) {
		return { kind: "exhausted", reason: "quota" };
	}
	const rate = timedUsage || code === 429 || RATE.test(msg);
	if (rate || (code && [408, 500, 502, 503, 504, 520, 524, 529].includes(code)) || TRANSIENT.test(msg)) {
		return {
			kind: "cooldown",
			reason: rate ? "rate limit" : "transient",
			retryAfterMs: Math.min(delay || 90_000, MAX_COOLDOWN_MS),
		};
	}
	return { kind: "none" };
}

/** Per-session health. Quota is provider-wide; transient errors can be model-specific. */
export class ProviderHealthTracker {
	private readonly states = new Map<string, ProviderHealthState>();
	// The undefined key is shared by all models. A late success cannot release a pool pause.
	private readonly cooldowns = new Map<
		string,
		Map<string | undefined, Extract<ProviderHealthState, { kind: "cooldown" }>>
	>();

	recordResponse(
		provider: string,
		status: number,
		headers: Record<string, string>,
		now = Date.now(),
		modelId?: string,
	): void {
		if (status < 200 || status >= 300) {
			this.recordError(provider, "", now, status, headers, modelId);
			return;
		}
		const state: ProviderHealthState = { kind: "healthy", updatedAt: now };
		for (const [key, value] of Object.entries(headers)) {
			const n = Number(value);
			if (!value.trim() || !Number.isFinite(n) || n < 0) continue;
			if (/^(x-ratelimit-remaining-requests|anthropic-ratelimit-requests-remaining)$/i.test(key))
				state.remainingRequests = n;
			if (/^(x-ratelimit-remaining-tokens|anthropic-ratelimit-tokens-remaining)$/i.test(key))
				state.remainingTokens = n;
		}
		this.states.set(provider, state);
		if (modelId) this.cooldowns.get(provider)?.delete(modelId);
		// A successful request can consume the last unit. Never guess a reset deadline.
		if (!modelId || (state.remainingRequests !== 0 && state.remainingTokens !== 0)) return;
		let delay = 0;
		for (const [key, value] of Object.entries(headers)) {
			const reset = /^(?:x-ratelimit-reset-(requests|tokens)|anthropic-ratelimit-(requests|tokens)-reset)$/i.exec(
				key,
			);
			if (!reset) continue;
			const dimension = (reset[1] ?? reset[2]).toLowerCase();
			if ((dimension === "requests" ? state.remainingRequests : state.remainingTokens) !== 0) continue;
			const seconds = /^(\d+(?:\.\d+)?)s$/.exec(value);
			const ms = seconds ? Number(seconds[1]) * 1000 : /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) - now : 0;
			if (ms > 0 && ms <= MAX_COOLDOWN_MS) delay = Math.max(delay, ms);
		}
		if (delay) this.recordError(provider, "", now, 429, { "retry-after-ms": String(delay) }, modelId);
	}

	recordError(
		provider: string,
		message: string,
		now = Date.now(),
		status?: number,
		headers?: Record<string, string>,
		modelId?: string,
	): ProviderFailureClass {
		const failure = classifyProviderError(message, status, headers, now);
		if (failure.kind === "exhausted") {
			this.states.set(provider, { kind: "exhausted", sinceMs: now, reason: failure.reason, updatedAt: now });
		} else if (failure.kind === "cooldown") {
			if (message.includes(POOL_PAUSED)) modelId = undefined;
			const untilMs = now + failure.retryAfterMs;
			let models = this.cooldowns.get(provider);
			if (!models) {
				models = new Map();
				this.cooldowns.set(provider, models);
			}
			if ((models.get(modelId)?.untilMs ?? -Infinity) < untilMs) {
				models.set(modelId, { kind: "cooldown", untilMs, reason: failure.reason, updatedAt: now, modelId });
			}
		}
		return failure;
	}

	reset(): void {
		this.states.clear();
		this.cooldowns.clear();
	}

	markHealthy(provider: string, now = Date.now()): void {
		this.cooldowns.delete(provider);
		this.states.set(provider, { kind: "healthy", updatedAt: now });
	}

	getState(provider: string, now = Date.now(), modelId?: string): ProviderHealthState {
		const state = this.states.get(provider);
		if (state?.kind === "exhausted") return state;
		const models = this.cooldowns.get(provider);
		const pool = models?.get(undefined);
		if (pool && pool.untilMs > now) return pool;
		if (models) {
			if (modelId === undefined) {
				for (const cooldown of models.values()) if (cooldown.untilMs > now) return cooldown;
			} else {
				const cooldown = models.get(modelId);
				if (cooldown && cooldown.untilMs > now) return cooldown;
			}
		}
		return state ?? { kind: "healthy", updatedAt: now };
	}

	isAvailable(provider: string, now = Date.now(), modelId?: string): boolean {
		return this.getState(provider, now, modelId).kind === "healthy";
	}
}

export interface FallbackPolicy {
	enabled: boolean;
	models: readonly string[];
	allowPaid: boolean;
	allowCrossProvider: boolean;
}

/** Order is not consent. File and environment orders require stable provider/id pairs. */
export function loadFallbackPolicy(agentDir = getAgentDir()): FallbackPolicy {
	let config: Record<string, unknown> = {};
	try {
		const data: unknown = JSON.parse(readFileSync(join(agentDir, "failover.json"), "utf8"));
		if (Array.isArray(data)) config.models = data;
		else if (data && typeof data === "object") config = Object.fromEntries(Object.entries(data));
	} catch {
		// Optional local configuration. Missing or invalid files confer no permissions.
	}
	const enabled = (env: string | undefined, value: unknown) =>
		env === undefined ? value === true : env === "1" || env === "true";
	const envOrder = process.env.LYRA_FALLBACK_MODELS?.trim();
	const order = envOrder ? envOrder.split(",") : config.models;
	return {
		models: Array.isArray(order)
			? order.filter((x): x is string => typeof x === "string" && /^[^/]+\/.+/.test(x.trim())).map((x) => x.trim())
			: [],
		enabled: enabled(process.env.LYRA_FALLBACK_ENABLED, config.enabled),
		allowPaid: enabled(process.env.LYRA_FALLBACK_ALLOW_PAID, config.allowPaid),
		allowCrossProvider: enabled(process.env.LYRA_FALLBACK_ALLOW_CROSS_PROVIDER, config.allowCrossProvider),
	};
}

export function loadConfiguredFallbackModels(agentDir = getAgentDir()): string[] {
	return [...loadFallbackPolicy(agentDir).models];
}

/** Bare names must be unique. Never interpret a missing provider/id as another provider's model id. */
export function configuredModel(models: readonly Model<Api>[], spec: string): Model<Api> | undefined {
	const slash = spec.indexOf("/");
	if (slash >= 0) return models.find((m) => m.provider === spec.slice(0, slash) && m.id === spec.slice(slash + 1));
	const matches = models.filter((m) => m.id === spec);
	return matches.length === 1 ? matches[0] : undefined;
}

export interface ResolveFailoverOptions {
	failedModel: Model<Api>;
	availableModels: readonly Model<Api>[];
	health: ProviderHealthTracker;
	configuredFallbacks?: readonly string[];
	enabled?: boolean;
	allowPaid?: boolean;
	allowCrossProvider?: boolean;
	thinkingLevel?: ModelThinkingLevel;
	eligible?: (model: Model<Api>) => boolean;
	now?: number;
}

/** Remote zero rates may mean unknown pricing or a metered subscription. */
export function isFreeLocalModel(m: Model<Api>): boolean {
	return (
		/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(m.baseUrl) &&
		m.cost.input === 0 &&
		m.cost.output === 0 &&
		m.cost.cacheRead === 0 &&
		m.cost.cacheWrite === 0 &&
		!m.cost.tiers?.length
	);
}

/** Only explicit physical targets with at least the selected model's capability envelope. */
export function resolveFailoverModel(options: ResolveFailoverOptions): Model<Api> | undefined {
	const { failedModel: source, availableModels, health, now = Date.now() } = options;
	if (!options.enabled || isFastFallbackDisabled() || source.api === "pi-virtual") return;
	for (const spec of options.configuredFallbacks ?? []) {
		const m = configuredModel(availableModels, spec);
		if (!m || m.api === "pi-virtual" || !health.isAvailable(m.provider, now, m.id)) continue;
		if (m.provider === source.provider && m.id === source.id) continue;
		// A custom endpoint on the same provider can still cross a trust boundary.
		if (
			(m.provider !== source.provider || m.baseUrl !== source.baseUrl) &&
			(!options.allowCrossProvider || !spec.includes("/"))
		)
			continue;
		if (!options.allowPaid && !isFreeLocalModel(m)) continue;
		if (
			!(
				m.contextWindow > 0 &&
				m.contextWindow >= source.contextWindow &&
				m.maxTokens > 0 &&
				m.maxTokens >= source.maxTokens
			)
		)
			continue;
		if ((source.reasoning && !m.reasoning) || !source.input.every((input) => m.input.includes(input))) continue;
		if (options.thinkingLevel && !getSupportedThinkingLevels(m).includes(options.thinkingLevel)) continue;
		if (!options.eligible || options.eligible(m)) return m;
	}
	return undefined;
}

/** Passive summary: no probes, raw errors, headers or credentials. */
export function formatProviderHealthSummary(
	availableModels: readonly Model<Api>[],
	health: ProviderHealthTracker,
	activeModel: Model<Api> | undefined,
	configuredFallbacks: readonly string[],
	now = Date.now(),
): string {
	const providers = Map.groupBy(availableModels, (m) => m.provider);
	const lines = ["Providers & Failover Status (passive):"];
	if (!providers.size) lines.push("No authenticated providers found. Run /login to connect an AI provider.");
	for (const [provider, models] of providers) {
		const state = health.getState(provider, now);
		let status: string;
		switch (state.kind) {
			case "healthy":
				status = "ok";
				if (state.remainingRequests !== undefined) status += ` req:${state.remainingRequests}`;
				if (state.remainingTokens !== undefined) status += ` tok:${state.remainingTokens}`;
				break;
			case "cooldown":
				if (state.modelId === undefined) {
					status = `cooldown ${Math.ceil((state.untilMs - now) / 1000)}s (${state.reason}, all models)`;
				} else {
					const cooling = models.flatMap(({ id }) => {
						const model = health.getState(provider, now, id);
						return model.kind === "cooldown"
							? [`${id} ${Math.ceil((model.untilMs - now) / 1000)}s (${model.reason})`]
							: [];
					});
					status = cooling.length
						? `cooldown (${cooling.length}/${models.length}) cooling: ${cooling.join(", ")}`
						: "ok";
				}
				break;
			case "exhausted":
				status = `exhausted (${state.reason})`;
				break;
		}
		lines.push(
			`- ${provider}${activeModel?.provider === provider ? " (active)" : ""}: ${status} [${models.length} models]`,
		);
	}
	lines.push(`Fallback order: ${configuredFallbacks.join(" -> ") || "none"}`);
	return lines.join("\n");
}
