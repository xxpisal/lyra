/** Route only the current SDK request, before authentication and before observable output. */
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	hasApi,
	isContextOverflow,
	lazyStream,
	type Model,
	type ModelsSimpleStreamOptions,
	type ProviderResponse,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { estimateTokens, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { isFastFallbackDisabled } from "./factory.ts";
import {
	type FallbackPolicy,
	isFreeLocalModel,
	type ProviderFailureClass,
	type ProviderHealthTracker,
	permanentFailure,
	resolveFailoverModel,
} from "./failover.ts";
import type { TokenBudgetSpec } from "./types.ts";

export interface RequestRouting {
	policy: FallbackPolicy;
	pinned?: boolean;
	health: ProviderHealthTracker;
	scopedModels?: readonly { model: Model<Api> }[];
	remaining: () => TokenBudgetSpec;
	reserve?: (tokens: number, usd: number) => void;
	notify: (message: string, target?: Model<Api>) => void;
}

/** Keep session accounting and health, but never redirect an explicitly selected worker. */
export function pinRouting(routing: RequestRouting): RequestRouting {
	return { ...routing, pinned: true, policy: { ...routing.policy, enabled: false, models: [] } };
}

interface RequestGuard {
	settlePrimary?: (usage: Usage) => void;
	blocked: () => boolean;
	charge: (usage: Usage) => void;
	terminal: () => void;
}

type SessionStream = NonNullable<ModelRegistry["sessionStream"]>;
type Failure = {
	event: Extract<AssistantMessageEvent, { type: "error" }>;
	unsafe: boolean;
	failure: ProviderFailureClass;
};

/** The runtime, not this wrapper, builds each request and resolves target-specific auth. */
export function routeRequests(registry: ModelRegistry, routing: RequestRouting, guard: RequestGuard): SessionStream {
	return (source, context, options, stream) => {
		const { policy, health } = routing;
		const active = !routing.pinned && policy.enabled && !isFastFallbackDisabled() && policy.models.length > 0;
		if (!active) {
			const { events, record } = observe(routing.pinned ? physicalModel(source) : source, options, stream, health);
			void events.result().then(record);
			return events;
		}
		const canSwitch = () => policy.enabled && !options.deferred && !options.signal?.aborted && !guard.blocked();
		const choose = (usage?: Usage) => selectTarget(registry, routing, source, context, options, usage);

		async function* attempts(): AsyncGenerator<AssistantMessageEvent> {
			let target = canSwitch() && !health.isAvailable(source.provider, Date.now(), source.id) ? choose() : undefined;
			let reason = "cooldown";
			if (!target) {
				const result = yield* attempt(source, { ...options, maxRetries: 0 }, stream, health);
				if (!result) return;
				const { event, unsafe, failure } = result;
				guard.settlePrimary?.(event.error.usage);
				if (!unsafe && failure.kind !== "none" && canSwitch()) {
					reason = failure.reason;
					target = choose(event.error.usage);
					if (!target)
						routing.notify(
							`No eligible fallback for ${source.provider}/${source.id} (${reason}). Check /fallback, /health and budgets.`,
						);
				}
				if (!target) {
					guard.terminal();
					yield event;
					return;
				}
				guard.charge(event.error.usage);
			}
			// A single replacement is the entire budget, including preemptive routing.
			routing.notify(
				`${source.provider}/${source.id} (${reason}) -> ${target.provider}/${target.id} for this request only`,
				target,
			);
			const failed = yield* attempt(target, targetOptions(options, source), stream, health);
			if (failed) {
				guard.terminal();
				routing.notify(`Fallback ${target.provider}/${target.id} failed. Stopped without replay.`);
				yield failed.event;
			}
		}
		return lazyStream(source, async () => attempts(), undefined, options.signal);
	};
}

function selectTarget(
	registry: ModelRegistry,
	routing: RequestRouting,
	source: Model<Api>,
	context: TranscriptContext,
	options: ModelsSimpleStreamOptions,
	failed?: Usage,
) {
	const budget = routing.remaining();
	const tokens = (budget.maxTotalTokens ?? Infinity) - (failed?.totalTokens ?? 0);
	const usd = (budget.maxCostUsd ?? Infinity) - (failed?.cost.total ?? 0);
	if (!(tokens > 0 && usd > 0)) return;
	let input = 0;
	let images = 0;
	let peakImages = 0;
	for (const message of context.messages) {
		// Normalized system messages include prompt sections and toolsAdded schemas.
		input += estimateTokens(message) + 8;
		if ((message.role === "user" || message.role === "toolResult") && typeof message.content !== "string") {
			const count = message.content.filter((part) => part.type === "image").length;
			images += count;
			peakImages = Math.max(peakImages, count);
		}
	}
	const output = options.maxTokens ?? source.maxTokens;
	if (input + output > tokens) return;
	let estimate = 0;
	const selected = resolveFailoverModel({
		...routing.policy,
		configuredFallbacks: routing.policy.models.filter((name) => /^[^/]+\/.+/.test(name)),
		failedModel: source,
		availableModels: registry.getAvailable(),
		health: routing.health,
		thinkingLevel: options.reasoning ?? "off",
		eligible: (target) => {
			if (
				routing.scopedModels?.length &&
				!routing.scopedModels.some(({ model }) => model.provider === target.provider && model.id === target.id)
			)
				return false;
			const limits = target.inputLimits?.images;
			if (
				images &&
				(!target.input.includes("image") ||
					images > (limits?.maxPerRequest ?? Infinity) ||
					peakImages > (limits?.maxPerMessage ?? Infinity))
			)
				return false;
			if (output > target.maxTokens || input + output > target.contextWindow) return false;
			estimate = 0;
			if (usd === Infinity || isFreeLocalModel(target)) return true;
			const rates = [target.cost, ...(target.cost.tiers ?? [])];
			return rates.every((rate) => {
				const cost = (input * Math.max(rate.input, rate.cacheRead, rate.cacheWrite) + output * rate.output) / 1e6;
				estimate = Math.max(estimate, cost);
				return cost > 0 && cost <= usd;
			});
		},
	});
	if (selected) routing.reserve?.(input + output + (failed?.totalTokens ?? 0), estimate + (failed?.cost.total ?? 0));
	return selected;
}

function observe(
	model: Model<Api>,
	options: ModelsSimpleStreamOptions,
	stream: Parameters<SessionStream>[3],
	health: ProviderHealthTracker,
) {
	let response: ProviderResponse | undefined;
	const events = stream(model, {
		...options,
		onResponse(value, actual) {
			response = value;
			return options.onResponse?.(value, actual);
		},
	});
	function record(message: AssistantMessage): ProviderFailureClass {
		if (message.stopReason === "aborted" || options.signal?.aborted) return { kind: "none" };
		if (message.stopReason === "error") {
			return health.recordError(
				model.provider,
				message.errorMessage ?? "",
				Date.now(),
				response?.status,
				response?.headers,
				model.id,
			);
		}
		health.recordResponse(model.provider, response?.status ?? 200, response?.headers ?? {}, Date.now(), model.id);
		return { kind: "none" };
	}
	return {
		events,
		record,
		get status() {
			return response?.status;
		},
	};
}

async function* attempt(
	model: Model<Api>,
	options: ModelsSimpleStreamOptions,
	stream: Parameters<SessionStream>[3],
	health: ProviderHealthTracker,
): AsyncGenerator<AssistantMessageEvent, Failure | undefined> {
	options.signal?.throwIfAborted();
	const observed = observe(physicalModel(model), options, stream, health);
	const prefix: AssistantMessageEvent[] = [];
	let emitted = false;
	for await (const event of observed.events) {
		// Some adapters open an empty text block on setup failure. Hold at most that
		// prelude, never thinking, a tool, or a nonempty delta.
		if (!emitted && prefix.length < 4 && emptyPrelude(event)) {
			prefix.push(event);
			continue;
		}
		if (event.type === "error") {
			const unsafe = emitted || event.reason !== "error" || unsafeFailure(event.error, observed.status);
			const failure = observed.record(event.error);
			return { event, unsafe, failure };
		}
		if (!emitted) {
			yield* prefix;
			emitted = true;
		}
		if (event.type === "done") observed.record(event.message);
		yield event;
		if (event.type === "done") return;
	}
	throw new Error("Provider stream ended without a terminal event");
}

function emptyPrelude(event: AssistantMessageEvent): boolean {
	switch (event.type) {
		case "text_delta":
			return event.delta === "";
		case "text_end":
			return event.content === "";
		case "start":
		case "text_start":
			return event.partial.content.every((part) => part.type === "text" && !part.text);
		default:
			return false;
	}
}

/** Failures that must not trigger a replacement or a fresh chain attempt. */
export function unsafeFailure(message: AssistantMessage, status?: number): boolean {
	return (
		permanentFailure(message.errorMessage ?? "", status) ||
		message.content.some((part) => part.type !== "text" || !!part.text) ||
		message.usage.output > 0 ||
		isContextOverflow(message) ||
		/refus|safety|filter|block|policy|moderation/i.test(message.rawStopReason ?? "")
	);
}

// The Anthropic adapter otherwise permits server-side redirects outside the session order.
function physicalModel(model: Model<Api>): Model<Api> {
	if (!hasApi(model, "anthropic-messages") || !model.compat?.allowedFallbackModels?.length) return model;
	return { ...model, compat: { ...model.compat, allowedFallbackModels: [] } };
}

function targetOptions(options: ModelsSimpleStreamOptions, source: Model<Api>): ModelsSimpleStreamOptions {
	// Allowlist neutral options. In particular no key, headers, header/payload transforms,
	// environment, custom fetch, provider metadata, session cache or continuation state.
	return {
		signal: options.signal,
		reasoning: options.reasoning,
		thinkingBudgets: options.thinkingBudgets,
		maxTokens: options.maxTokens ?? source.maxTokens,
		timeoutMs: options.timeoutMs,
		toolChoice: options.toolChoice,
		disableContinuation: true,
		maxRetries: 0,
		onResponse: options.onResponse,
		onProviderStreamEvent: options.onProviderStreamEvent,
	};
}
