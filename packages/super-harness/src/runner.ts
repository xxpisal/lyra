import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, isRetryableAssistantError, type Model, type Usage } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	estimateTokens,
	getAgentDir,
	type InlineExtension,
	type ModelRegistry,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ToolActivityEvent } from "./activity.ts";
import { AGY_MISSING, AGY_NOTICE, checkAgyTask, findAgy, runAgy } from "./agy.ts";
import { appendAuditEntry } from "./audit.ts";
import { unfinishedWorkDisclosure } from "./behavior-spec.ts";
import { isFastFallbackDisabled } from "./factory.ts";
import { configuredModel, type FallbackPolicy, ProviderHealthTracker, resolveFailoverModel } from "./failover.ts";
import {
	checkRequestBudget,
	checkTokenBudget,
	createSubHarnessGuardrailsExtension,
	DEFAULT_ASK_FIRST_TOOLS,
	evaluatePermissionGate,
} from "./guardrails.ts";
import {
	extractHandoffNote,
	formatPhaseHandoffHistory,
	HANDOFF_NOTE_INSTRUCTION,
	resolvePhaseTask,
} from "./handoff.ts";
import { citedSources, describeHandoffSources, type HandoffSources, observeHandoffRead } from "./handoff-sources.ts";
import type { Performance } from "./performance.ts";
import { AGY_SUB_HARNESS } from "./presets.ts";
import { reuseReadContext } from "./read-context.ts";
import type { HarnessRegistry } from "./registry.ts";
import { type RequestRouting, routeRequests, unsafeFailure } from "./routing.ts";
import { resolveToolLoadout } from "./schema.ts";
import { ONLY_MESSAGE, SpecialistSession } from "./specialists.ts";
import type {
	ContextPolicySpec,
	HarnessModelTier,
	InvokeHarnessOutcome,
	InvokeHarnessRequest,
	ModelTierMap,
	SubHarnessEvent,
	SubHarnessRunResult,
	SubHarnessSpec,
	SubHarnessTask,
	SubHarnessUsage,
} from "./types.ts";

const DEFAULT_PARALLEL_CONCURRENCY = 4;

/** Return a zeroed SubHarnessUsage accumulator. */
export function createEmptyUsage(): SubHarnessUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: 0 };
}

/** Add `delta` usage counters into `target` in place. */
export function addUsage(target: SubHarnessUsage, delta: SubHarnessUsage): void {
	target.input += delta.input;
	target.output += delta.output;
	target.cacheRead += delta.cacheRead;
	target.cacheWrite += delta.cacheWrite;
	target.cost += delta.cost;
	target.totalTokens += delta.totalTokens;
	if (delta.peakPromptTokens !== undefined) {
		target.peakPromptTokens = Math.max(target.peakPromptTokens ?? 0, delta.peakPromptTokens);
	}
	if (delta.peakToolTextChars !== undefined) {
		target.peakToolTextChars = Math.max(target.peakToolTextChars ?? 0, delta.peakToolTextChars);
	}
	if (delta.toolTextChars !== undefined) target.toolTextChars = (target.toolTextChars ?? 0) + delta.toolTextChars;
	if (delta.readCalls !== undefined) target.readCalls = (target.readCalls ?? 0) + delta.readCalls;
	if (delta.repeatedReads !== undefined) target.repeatedReads = (target.repeatedReads ?? 0) + delta.repeatedReads;
}

/** Format numeric context counters for budget diagnostics and expanded results. */
export function formatContextProfile(usage: SubHarnessUsage): string {
	const { peakPromptTokens, toolTextChars, peakToolTextChars, readCalls, repeatedReads } = usage;
	if (!peakPromptTokens && !toolTextChars && !peakToolTextChars && !readCalls && !repeatedReads) return "";
	return (
		`peak prompt tokens=${peakPromptTokens ?? 0}, reads=${readCalls ?? 0}, repeats=${repeatedReads ?? 0}, ` +
		`tool text chars=${toolTextChars ?? 0}, peak tool text chars=${peakToolTextChars ?? 0}`
	);
}

type ReadHistory = Map<string, Map<number | undefined, Set<number | undefined>>>;

function isRepeatedRead(args: Record<string, unknown>, history: ReadHistory): boolean {
	// Model-supplied tool arguments are untrusted. Keep omitted ranges distinct from explicit defaults.
	const { path, offset, limit } = args;
	if (typeof path !== "string") return false;
	if (offset !== undefined && typeof offset !== "number") return false;
	if (limit !== undefined && typeof limit !== "number") return false;

	let offsets = history.get(path);
	if (!offsets) {
		offsets = new Map();
		history.set(path, offsets);
	}
	let limits = offsets.get(offset);
	if (!limits) {
		limits = new Set();
		offsets.set(offset, limits);
	}
	if (limits.has(limit)) return true;
	limits.add(limit);
	return false;
}

function recordToolUsage(
	event: Extract<AgentSessionEvent, { type: "turn_end" }>,
	usage: SubHarnessUsage,
	history: ReadHistory,
	sources: HandoffSources | undefined,
): void {
	if (!event.toolResults.length) return;
	const reads = new Map<string, Record<string, unknown>>();
	if (event.message.role === "assistant") {
		for (const part of event.message.content) {
			if (part.type === "toolCall" && part.name === "read") reads.set(part.id, part.arguments);
		}
	}
	let readCalls = 0;
	let repeatedReads = 0;
	for (const result of event.toolResults) {
		let chars = 0;
		for (const part of result.content) {
			if (part.type === "text") chars += part.text.length;
		}
		usage.toolTextChars = (usage.toolTextChars ?? 0) + chars;
		usage.peakToolTextChars = Math.max(usage.peakToolTextChars ?? 0, chars);
		if (result.toolName !== "read") continue;
		const args = reads.get(result.toolCallId);
		if (sources && args) observeHandoffRead(sources, args, result);
		if (result.isError) continue;
		readCalls++;
		if (args && isRepeatedRead(args, history)) repeatedReads++;
	}
	usage.readCalls = (usage.readCalls ?? 0) + readCalls;
	usage.repeatedReads = (usage.repeatedReads ?? 0) + repeatedReads;
}

export interface RunSubHarnessOptions {
	/** Working directory for the sub-harness session. Default: `process.cwd()`. */
	cwd?: string;
	/** Global Pi agent directory. Default: `getAgentDir()`. */
	agentDir?: string;
	/** Shared ModelRuntime (auth + model catalog) from the parent session. */
	modelRuntime?: ModelRuntime;
	accountProvider?: ExtensionFactory;
	/** Optional ModelRegistry fallback (e.g. from ExtensionContext) for resolving spec.model. */
	modelRegistry?: ModelRegistry;
	/** Default model inherited from the parent when the sub-harness does not specify one. */
	defaultModel?: Model<Api>;
	/** Optional logical tier -> model ID mapping (`fast`, `balanced`, `deep`). */
	modelTiers?: ModelTierMap;
	/** Shared passive health tracker for standalone runs. */
	providerHealth?: ProviderHealthTracker;
	/** Session telemetry and optional fast-tier routing. */
	performance?: Pick<Performance, "record" | "select">;
	/** Optional explicit fallback model IDs (`provider/id` or `id`) tried in order on failover. */
	fallbackModels?: readonly string[];
	/** Explicit standalone consent; an order alone never grants permission. */
	fallbackPolicy?: Omit<FallbackPolicy, "models"> & { models?: readonly string[] };
	/** Parent session policy, limits, health and notifications. */
	routing?: RequestRouting;
	/** Default thinking level inherited from the parent when the sub-harness does not specify one. */
	defaultThinkingLevel?: ThinkingLevel;
	/** SettingsManager to share with the sub-harness session (overridden if spec defines contextPolicy). */
	settingsManager?: SettingsManager;
	/** Optional phase label for phased handoff tracking. */
	phase?: string;
	/** Optional key to reuse a warm sub-harness session across follow-up turns. */
	sessionKey?: string;
	/** Pool holding warm resumable sub-harness sessions. */
	sessionPool?: SubHarnessSessionPool;
	/** Trusted host authorization. Never populated from model arguments. */
	agy?: {
		origin: "direct" | "router";
		check: () => string | undefined;
		confirm: (title: string, message: string, signal: AbortSignal) => Promise<boolean>;
	};
	/** Interactive confirmation callback used by `ask_first` permission gates. */
	confirm?: (title: string, message: string) => Promise<boolean>;
	/** Abort signal propagated from the parent session / user Ctrl+C. */
	signal?: AbortSignal;
	/** Streaming event callback for progress display. */
	onEvent?: (event: SubHarnessEvent) => void;
	/** In-process tool activity with raw arguments and results. */
	onActivity?: (event: ToolActivityEvent) => void;
}

interface InvocationOptions extends RunSubHarnessOptions {
	signal: AbortSignal;
	agySignal: AbortSignal;
}

function resolveTierModelId(
	tier: HarnessModelTier | undefined,
	modelTiers: ModelTierMap | undefined,
): string | undefined {
	if (!tier) return undefined;
	const configured = modelTiers?.[tier];
	if (configured) return configured;
	switch (tier) {
		case "fast":
			return process.env.LYRA_MODEL_FAST;
		case "balanced":
			return process.env.LYRA_MODEL_BALANCED;
		case "deep":
			return process.env.LYRA_MODEL_DEEP;
	}
}

function resolveSpecModel(
	spec: SubHarnessSpec,
	task: string,
	options: RunSubHarnessOptions,
	routing: RequestRouting,
): Model<Api> | undefined {
	const baseline = options.defaultModel;
	const tier = resolveTierModelId(spec.tier, options.modelTiers);
	const requested = spec.model ?? tier;
	const available = options.modelRuntime?.getAvailableSnapshot() ?? options.modelRegistry?.getAvailable() ?? [];
	if (requested) {
		const model = configuredModel(available, requested);
		if (!model || model.api === "pi-virtual") return;
		if (
			routing.scopedModels?.length &&
			!routing.scopedModels.some((item) => item.model.provider === model.provider && item.model.id === model.id)
		)
			return;
		// A tool-created or project spec cannot authorize a new destination by naming it.
		if (
			spec.model &&
			spec.source.kind !== "user" &&
			spec.source.kind !== "builtin" &&
			(model.provider !== baseline?.provider || model.id !== baseline.id) &&
			(!tier || configuredModel(available, tier) !== model)
		)
			return;
		return model;
	}
	if (!baseline || spec.tier !== "fast" || options.sessionKey || !options.performance || isFastFallbackDisabled())
		return baseline;
	const { policy, health } = routing;
	const candidates: Model<Api>[] = [baseline];
	if (policy.enabled && !routing.scopedModels?.length) {
		for (const specifier of policy.models) {
			const approved = resolveFailoverModel({
				...policy,
				failedModel: baseline,
				availableModels: available,
				health,
				configuredFallbacks: [specifier],
				allowCrossProvider: false,
			});
			if (approved) candidates.push(approved);
		}
	}
	const selected = options.performance.select(spec, task, candidates, baseline);
	return candidates.includes(selected) ? selected : baseline;
}

function buildSubHarnessSettingsManager(
	baseSettings: SettingsManager | undefined,
	contextPolicy: ContextPolicySpec | undefined,
): SettingsManager {
	const base = baseSettings?.getSettings();
	return SettingsManager.inMemory({
		...base,
		compaction: { ...base?.compaction, ...contextPolicy?.compaction },
		cacheWarming: contextPolicy?.cacheWarming ?? base?.cacheWarming,
	});
}

interface PooledSubHarnessSession {
	session: AgentSession;
	modelKey: string;
	cwd: string;
}

/** In-memory pool of warm resumable sub-harness sessions keyed by `${harnessId}:${sessionKey}`. */
export class SubHarnessSessionPool {
	private readonly sessions = new Map<string, PooledSubHarnessSession>();

	private makeKey(harnessId: string, sessionKey: string): string {
		return `${harnessId}:${sessionKey}`;
	}

	/** Retrieve a warm session if it matches `modelKey` and `cwd`. */
	get(harnessId: string, sessionKey: string, modelKey: string, cwd: string): AgentSession | undefined {
		const entry = this.sessions.get(this.makeKey(harnessId, sessionKey));
		if (!entry) return undefined;
		if (entry.modelKey !== modelKey || entry.cwd !== cwd) {
			entry.session.dispose();
			this.sessions.delete(this.makeKey(harnessId, sessionKey));
			return undefined;
		}
		return entry.session;
	}

	/** Store a warm session under `${harnessId}:${sessionKey}`, disposing any previous one. */
	set(harnessId: string, sessionKey: string, session: AgentSession, modelKey: string, cwd: string): void {
		const key = this.makeKey(harnessId, sessionKey);
		const prev = this.sessions.get(key);
		if (prev && prev.session !== session) {
			prev.session.dispose();
		}
		this.sessions.set(key, { session, modelKey, cwd });
	}

	/** Dispose and remove a single pooled session. */
	delete(harnessId: string, sessionKey: string): void {
		const key = this.makeKey(harnessId, sessionKey);
		const entry = this.sessions.get(key);
		if (entry) {
			entry.session.dispose();
			this.sessions.delete(key);
		}
	}

	/** Return the number of warm sessions currently held in the pool. */
	size(): number {
		return this.sessions.size;
	}

	/** Dispose all pooled sessions (called on parent `session_shutdown`). */
	disposeAll(): void {
		for (const entry of this.sessions.values()) {
			entry.session.dispose();
		}
		this.sessions.clear();
	}
}

const THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly ThinkingLevel[];
const VALID_THINKING_LEVELS = new Set<ThinkingLevel>(THINKING_LEVELS);

function pinnedThinkingLevel(): ThinkingLevel | undefined {
	const pinned = process.env.LYRA_PIN_THINKING as ThinkingLevel | undefined;
	return pinned && VALID_THINKING_LEVELS.has(pinned) ? pinned : undefined;
}

function resolveThinkingLevel(
	spec: SubHarnessSpec,
	defaultThinkingLevel: ThinkingLevel | undefined,
): ThinkingLevel | undefined {
	const pinned = pinnedThinkingLevel();
	if (pinned) return pinned;
	const fastOverride = process.env.LYRA_FAST_THINKING as ThinkingLevel | undefined;
	if (
		fastOverride &&
		VALID_THINKING_LEVELS.has(fastOverride) &&
		(spec.tier === "fast" || spec.thinkingLevel === "low")
	) {
		return fastOverride;
	}
	return spec.thinkingLevel ?? defaultThinkingLevel;
}

/** Raise inherited reasoning one step for costly changes. Explicit specialist and task choices stay fixed. */
export function adaptThinkingLevel(
	task: string,
	level: ThinkingLevel | undefined,
): { level: ThinkingLevel | undefined; task: string } {
	const pinned = /^Thinking:\s*(off|minimal|low|medium|high|xhigh|max)\b/i.exec(task);
	if (pinned) return { level: pinned[1].toLowerCase() as ThinkingLevel, task };
	const costly = /\b(schema|migration|api|auth|security|secret|credential|encrypt|persistent)\b/i.test(task);
	if (!costly || !level) return { level, task };
	const next = THINKING_LEVELS[THINKING_LEVELS.indexOf(level) + 1];
	// `max` is a model-specific ceiling, not a Lyra escalation step.
	if (!next || next === "max") return { level, task };
	return {
		level: next,
		task: `${task}\n\nReasoning raised ${level} -> ${next}: schema, API, security, or persistent-data risk.`,
	};
}

/** Run a single specialized sub-harness in an isolated in-process Pi AgentSession. */
export async function runSubHarness(
	spec: SubHarnessSpec,
	task: string,
	options: RunSubHarnessOptions = {},
): Promise<SubHarnessRunResult> {
	if (spec.id === "agy") return stopped({ harnessId: spec.id, task }, options, "Use the session runner for AGY.");
	return withParentBudget(options, (child) => runRequest(spec, task, child));
}

// Session routing objects share the parent's remaining-budget callback. The parent
// charges a whole invocation at once, so keep reservations through the last worker.
const reservations = new WeakMap<RequestRouting["remaining"], Set<{ tokens: number; usd: number }>>();

async function withParentBudget<T>(
	options: RunSubHarnessOptions,
	run: (child: RunSubHarnessOptions) => Promise<T>,
): Promise<T> {
	const parent = options.routing;
	if (!parent) return run(options);
	const pending = reservations.get(parent.remaining) ?? new Set<{ tokens: number; usd: number }>();
	reservations.set(parent.remaining, pending);
	const held = { tokens: 0, usd: 0 };
	const routing: RequestRouting = {
		...parent,
		remaining() {
			const budget = parent.remaining();
			let maxTotalTokens = budget.maxTotalTokens ?? Infinity;
			let maxCostUsd = budget.maxCostUsd ?? Infinity;
			for (const entry of pending) {
				maxTotalTokens -= entry.tokens;
				maxCostUsd -= entry.usd;
			}
			return { maxTotalTokens, maxCostUsd };
		},
		reserve(tokens, usd) {
			held.tokens += tokens;
			held.usd += usd;
			pending.add(held);
		},
	};
	try {
		return await run({ ...options, routing });
	} finally {
		pending.delete(held);
	}
}

const MAX_CITATION_NOTE_CHARS = 4096;

function canCheckHandoffSources(spec: SubHarnessSpec, tools: readonly string[], cwd: string): boolean {
	if (spec.source.kind === "ephemeral" || !tools.includes("read")) return false;
	const gate = spec.permissionGate;
	if (!gate) return true;
	if (gate.kind === "ask_first") return !(gate.tools ?? DEFAULT_ASK_FIRST_TOOLS).some((tool) => tool === "read");
	return evaluatePermissionGate(gate, "read", {}, cwd) === undefined;
}

interface PhaseSources {
	cwd: string;
	sources: HandoffSources;
}

// Guardrail callbacks outlive the first prompt when a session is pooled.
const policyBlocks = new WeakSet<AgentSession>();

interface Recovery {
	blocked?: boolean;
	priorUsage?: SubHarnessUsage;
}

interface PhaseHandoff {
	previous?: PhaseSources & { phaseNumber: number };
	completed?: PhaseSources;
}

async function runRequest(
	spec: SubHarnessSpec,
	task: string,
	options: RunSubHarnessOptions,
	handoff?: PhaseHandoff,
	recovery: Recovery = {},
): Promise<SubHarnessRunResult> {
	const usage = recovery.priorUsage ? { ...recovery.priorUsage } : createEmptyUsage();
	if (options.signal?.aborted) {
		const aborted: SubHarnessRunResult = {
			kind: "aborted",
			harnessId: spec.id,
			...(options.phase ? { phase: options.phase } : {}),
			task,
			partialOutput: "",
			handoffNote: "",
			turns: 0,
			usage,
		};
		options.onEvent?.({ kind: "done", result: aborted });
		return aborted;
	}

	const routing: RequestRouting = options.routing ?? {
		policy: {
			enabled: false,
			allowPaid: false,
			allowCrossProvider: false,
			...options.fallbackPolicy,
			models: options.fallbackPolicy?.models ?? options.fallbackModels ?? [],
		},
		health: options.providerHealth ?? new ProviderHealthTracker(),
		remaining: () => ({}),
		notify: () => {},
	};
	const model = resolveSpecModel(spec, task, options, routing);
	if (!model) {
		recovery.blocked = true;
		const failed: SubHarnessRunResult = {
			kind: "failed",
			harnessId: spec.id,
			phase: options.phase,
			task,
			error: "No approved model available for this harness. Check the selected model and explicit tier or model override.",
			partialOutput: "",
			handoffNote: "",
			turns: 0,
			usage,
		};
		options.onEvent?.({ kind: "done", result: failed });
		return failed;
	}
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const settingsManager = buildSubHarnessSettingsManager(options.settingsManager, spec.contextPolicy);
	const inherited = resolveThinkingLevel(spec, options.defaultThinkingLevel);
	const adapted =
		pinnedThinkingLevel() || spec.thinkingLevel ? { level: inherited, task } : adaptThinkingLevel(task, inherited);
	const thinkingLevel = adapted.level;
	task = adapted.task;
	const resolvedTools = resolveToolLoadout(spec.tools);
	const capture: PhaseSources | undefined =
		handoff && canCheckHandoffSources(spec, resolvedTools, cwd)
			? { cwd: resolve(cwd), sources: new Map() }
			: undefined;
	const modelKey = `${model.provider}/${model.id}`;
	const usePool = Boolean(options.sessionKey && options.sessionPool);

	let session: AgentSession | undefined =
		usePool && options.sessionKey && options.sessionPool
			? options.sessionPool.get(spec.id, options.sessionKey, modelKey, cwd)
			: undefined;

	if (!session) {
		const extensionFactories: InlineExtension[] = [
			{
				name: `guardrails:${spec.id}`,
				factory: createSubHarnessGuardrailsExtension({
					harnessId: spec.id,
					cwd,
					permissionGate: spec.permissionGate,
					qualityGate: spec.qualityGate,
					inputFirewall: spec.inputFirewall,
					maxToolResultChars: spec.contextPolicy?.maxToolResultChars,
					confirm: options.confirm,
					onBlocked: (toolName, reason) => {
						if (session) policyBlocks.add(session);

						appendAuditEntry(cwd, { kind: "tool_blocked", harnessId: spec.id, toolName, detail: reason });
						options.onEvent?.({ kind: "tool_blocked", harnessId: spec.id, toolName, reason });
					},
					onInjectionFlagged: (toolName, mode, matches) => {
						if (session && mode === "block") policyBlocks.add(session);
						appendAuditEntry(cwd, {
							kind: "injection_flagged",
							harnessId: spec.id,
							toolName,
							detail: `${mode}: ${matches.join(", ")}`,
						});
						options.onEvent?.({ kind: "tool_injection_flagged", harnessId: spec.id, toolName, mode, matches });
					},
					onSecretsRedacted: (toolName, kinds) => {
						appendAuditEntry(cwd, {
							kind: "secret_redacted",
							harnessId: spec.id,
							toolName,
							detail: kinds.join(", "),
						});
					},
				}),
			},
		];

		const accountProvider = options.accountProvider;
		if (accountProvider && !options.modelRuntime) {
			extensionFactories.push({ name: "lyra-accounts", factory: accountProvider });
		}

		if (resolvedTools.includes("read")) {
			extensionFactories.push({
				name: `read-context:${spec.id}`,
				factory(pi) {
					pi.on("context", (event) => {
						const messages = reuseReadContext(event.messages);
						if (messages !== event.messages) return { messages };
					});
				},
			});
		}

		const effectiveSystemPrompt = `${spec.systemPrompt}${HANDOFF_NOTE_INSTRUCTION}`;
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			extensionFactories,
			noPromptTemplates: true,
			noThemes: true,
			noSkills: !(spec.skills && spec.skills.length > 0),
			additionalSkillPaths: spec.skills,
			systemPromptOverride: () => effectiveSystemPrompt,
		});
		await resourceLoader.reload();

		const created = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime: options.modelRuntime,
			model,
			thinkingLevel,
			...(resolvedTools.length === 0 ? { noTools: "all" as const } : { tools: resolvedTools }),
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
		});
		session = created.session;

		if (extensionFactories.length > 0) {
			await session.bindExtensions({});
		}

		if (usePool && options.sessionKey && options.sessionPool) {
			options.sessionPool.set(spec.id, options.sessionKey, session, modelKey, cwd);
		}
	}

	const readHistory: ReadHistory = new Map();
	let turns = 0;
	let partialOutput = "";
	let cancelled = false;
	let maxTurnsExceeded = false;
	let budgetError: string | undefined;
	let lastErrorMessage: string | undefined;
	let terminal = false;
	let modelName = modelKey;
	const charge = (delta: Usage) => {
		const promptTokens = delta.input + delta.cacheRead + delta.cacheWrite;
		addUsage(usage, { ...delta, cost: delta.cost.total, peakPromptTokens: promptTokens });
	};
	const remaining = () => {
		const parent = routing.remaining();
		return {
			maxTotalTokens: Math.min(
				parent.maxTotalTokens ?? Infinity,
				(spec.tokenBudget?.maxTotalTokens ?? Infinity) - usage.totalTokens,
			),
			maxCostUsd: Math.min(parent.maxCostUsd ?? Infinity, (spec.tokenBudget?.maxCostUsd ?? Infinity) - usage.cost),
		};
	};
	// Parent usage settles after the whole invocation. Hold actual usage across siblings and retries,
	// replacing any provisional fallback reservation when its turn finishes.
	let heldTokens = usage.totalTokens;
	let heldUsd = usage.cost;
	let provisionalTokens = 0;
	let provisionalUsd = 0;
	let warned = false;
	function reservePrimary(tokens: number, usd: number) {
		routing.reserve?.(tokens - provisionalTokens, usd - provisionalUsd);
		heldTokens += tokens - provisionalTokens;
		heldUsd += usd - provisionalUsd;
		provisionalTokens = tokens;
		provisionalUsd = usd;
	}
	const registry = session.extensionRunner.getModelRegistry();
	const route = routeRequests(
		registry,
		{
			...routing,
			remaining() {
				// A fallback replaces this primary attempt, not another worker's reservation.
				const budget = routing.remaining();
				return {
					maxTotalTokens: Math.min(
						(budget.maxTotalTokens ?? Infinity) + provisionalTokens,
						(spec.tokenBudget?.maxTotalTokens ?? Infinity) - usage.totalTokens,
					),
					maxCostUsd: Math.min(
						(budget.maxCostUsd ?? Infinity) + provisionalUsd,
						(spec.tokenBudget?.maxCostUsd ?? Infinity) - usage.cost,
					),
				};
			},
			reserve(tokens, usd) {
				reservePrimary(0, 0);
				heldTokens += tokens;
				heldUsd += usd;
				routing.reserve?.(tokens, usd);
			},
		},
		{
			charge,
			// Release unused capacity immediately, before siblings choose a replacement.
			settlePrimary: (actual) => reservePrimary(actual.totalTokens, actual.cost.total),
			blocked: () =>
				Boolean(
					recovery.blocked ||
						turns ||
						spec.model ||
						resolveTierModelId(spec.tier, options.modelTiers) ||
						policyBlocks.has(session) ||
						options.signal?.aborted ||
						model.api === "pi-virtual",
				),
			terminal: () => {
				terminal = true;
				recovery.blocked = true;
			},
		},
	);

	registry.sessionStream = (...args) => {
		const available = remaining();
		budgetError = checkRequestBudget(available);
		if (budgetError) throw new Error(budgetError);
		const [source, context, request] = args;
		const parent = routing.remaining();
		const tokens = parent.maxTotalTokens ?? Infinity;
		const usd = parent.maxCostUsd ?? Infinity;
		if (tokens !== Infinity || usd !== Infinity) {
			const input = context.messages.reduce((sum, message) => sum + estimateTokens(message) + 8, 0);
			const output = request.maxTokens ?? source.maxTokens;
			const rates = [source.cost, ...(source.cost.tiers ?? [])];
			const cost = Math.max(
				...rates.map(
					(rate) => (input * Math.max(rate.input, rate.cacheRead, rate.cacheWrite) + output * rate.output) / 1e6,
				),
			);
			reservePrimary(
				tokens === Infinity ? 0 : Math.min(tokens, input + output),
				usd === Infinity ? 0 : Math.min(usd, cost),
			);
		}
		if (
			!warned &&
			turns > 0 &&
			((available.maxTotalTokens ?? Infinity) < usage.totalTokens / turns ||
				(available.maxCostUsd ?? Infinity) < usage.cost / turns)
		) {
			warned = true;
			routing.notify(
				`${spec.id}: remaining budget is below the average cost of one turn. Check /budget before continuing.`,
			);
		}
		return route(...args);
	};

	const onAbort = () => {
		void session.abort();
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });

	const activityRunId = options.onActivity ? randomUUID() : undefined;
	const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
		switch (event.type) {
			case "message_update":
				if (event.assistantMessageEvent.type === "text_delta") {
					partialOutput += event.assistantMessageEvent.delta;
					options.onEvent?.({
						kind: "text_delta",
						harnessId: spec.id,
						delta: event.assistantMessageEvent.delta,
					});
				}
				break;
			case "tool_execution_start":
				recovery.blocked = true;
				options.onActivity?.({
					kind: "start",
					id: `${activityRunId}:${event.toolCallId}`,
					harnessId: spec.id,
					tool: event.toolName,
					args: event.args,
				});
				options.onEvent?.({
					kind: "tool_start",
					harnessId: spec.id,
					toolName: event.toolName,
					args: (event.args ?? {}) as Record<string, unknown>,
				});
				break;
			case "tool_execution_end":
				options.onActivity?.({
					kind: "end",
					id: `${activityRunId}:${event.toolCallId}`,
					harnessId: spec.id,
					tool: event.toolName,
					isError: event.isError,
					result: event.result,
				});
				options.onEvent?.({
					kind: "tool_end",
					harnessId: spec.id,
					toolName: event.toolName,
					isError: event.isError,
				});
				break;
			case "turn_end": {
				// The SDK emits a synthetic error turn when admission rejects a request.
				if (budgetError) break;
				turns += 1;
				recordToolUsage(event, usage, readHistory, capture?.sources);
				if (event.message.role === "assistant") {
					charge(event.message.usage);
					routing.reserve?.(usage.totalTokens - heldTokens, usage.cost - heldUsd);
					heldTokens = usage.totalTokens;
					heldUsd = usage.cost;
					provisionalTokens = provisionalUsd = 0;
					modelName = `${event.message.provider}/${event.message.model}`;
					if (event.message.stopReason === "aborted") cancelled = true;
					lastErrorMessage = undefined;
					if (event.message.stopReason === "error") {
						lastErrorMessage = event.message.errorMessage ?? "Model returned an error response";
						// Disabled routing leaves SDK retries alone, but must not replay a chain after output.
						if (!terminal && unsafeFailure(event.message)) recovery.blocked = true;
						if (terminal && isRetryableAssistantError(event.message)) void session.abort();
					}
				}
				options.onEvent?.({
					kind: "turn_end",
					harnessId: spec.id,
					turn: turns,
					...(activityRunId && { activityRunId, metrics: { totalTokens: usage.totalTokens, cost: usage.cost } }),
				});

				const exceeded = checkTokenBudget(usage, spec.tokenBudget);
				if (exceeded) {
					budgetError = exceeded;
					void session.abort();
				} else if (spec.maxTurns !== undefined && turns >= spec.maxTurns) {
					maxTurnsExceeded = true;
					void session.abort();
				}
				break;
			}
		}
	});

	options.onEvent?.({
		kind: "start",
		...(activityRunId && { activityRunId }),
		harnessId: spec.id,
		task,
		...(options.phase ? { phase: options.phase } : {}),
	});

	let result: SubHarnessRunResult;
	try {
		const previous = handoff?.previous;
		let prompt = task;
		if (previous && previous.cwd === capture?.cwd) {
			const status = await describeHandoffSources(previous.cwd, previous.sources);
			if (status) prompt += `\n\nPhase ${previous.phaseNumber} only; earlier notes are unchecked.\n${status}`;
		}
		if (options.signal?.aborted) throw options.signal.reason;
		await session.prompt(prompt);
		const finalText = session.getLastAssistantText() ?? partialOutput;
		const handoffNote = extractHandoffNote(finalText);
		const phaseField = options.phase ? { phase: options.phase } : {};

		if (options.signal?.aborted || (cancelled && budgetError === undefined && !maxTurnsExceeded)) {
			result = {
				kind: "aborted",
				harnessId: spec.id,
				...phaseField,
				task,
				partialOutput: finalText,
				handoffNote,
				turns,
				usage,
				model: modelName,
			};
		} else if (budgetError !== undefined) {
			const profile = formatContextProfile(usage);
			result = {
				kind: "failed",
				harnessId: spec.id,
				...phaseField,
				task,
				error:
					`Sub-harness "${spec.id}": ${budgetError}; cumulative usage: input=${usage.input}, output=${usage.output}, ` +
					`cache reads=${usage.cacheRead}, cache writes=${usage.cacheWrite}, cost=$${usage.cost}; ` +
					`current attempt turns=${turns}${profile ? `; ${profile}` : ""}. ${unfinishedWorkDisclosure()}`,
				partialOutput: finalText,
				handoffNote,
				turns,
				usage,
				model: modelName,
			};
		} else if (maxTurnsExceeded) {
			result = {
				kind: "failed",
				harnessId: spec.id,
				...phaseField,
				task,
				error: `Sub-harness "${spec.id}" reached maxTurns limit (${spec.maxTurns})`,
				partialOutput: finalText,
				handoffNote,
				turns,
				usage,
				model: modelName,
			};
		} else if (lastErrorMessage !== undefined) {
			result = {
				kind: "failed",
				harnessId: spec.id,
				...phaseField,
				task,
				error: lastErrorMessage,
				partialOutput: finalText,
				handoffNote,
				turns,
				usage,
				model: modelName,
			};
		} else {
			result = {
				kind: "completed",
				harnessId: spec.id,
				...phaseField,
				task,
				output: finalText,
				handoffNote,
				turns,
				usage,
				model: modelName,
			};
		}
	} catch (error) {
		const finalText = session.getLastAssistantText() ?? partialOutput;
		const handoffNote = extractHandoffNote(finalText);
		const phaseField = options.phase ? { phase: options.phase } : {};

		if (options.signal?.aborted || (cancelled && budgetError === undefined && !maxTurnsExceeded)) {
			result = {
				kind: "aborted",
				harnessId: spec.id,
				...phaseField,
				task,
				partialOutput: finalText,
				handoffNote,
				turns,
				usage,
				model: modelName,
			};
		} else {
			result = {
				kind: "failed",
				harnessId: spec.id,
				...phaseField,
				task,
				error: error instanceof Error ? error.message : String(error),
				partialOutput: finalText,
				handoffNote,
				turns,
				usage,
				model: modelName,
			};
		}
	} finally {
		registry.sessionStream = undefined;
		if (policyBlocks.delete(session) || partialOutput || cancelled || budgetError !== undefined || maxTurnsExceeded) {
			recovery.blocked = true;
		}
		unsubscribe();
		options.signal?.removeEventListener("abort", onAbort);
		if (!usePool) {
			session.dispose();
		} else if (options.signal?.aborted && options.sessionKey && options.sessionPool) {
			options.sessionPool.delete(spec.id, options.sessionKey);
		}
	}

	if (
		result.kind === "completed" &&
		handoff &&
		capture?.sources.size &&
		result.handoffNote.length <= MAX_CITATION_NOTE_CHARS
	) {
		const sources = citedSources(capture.sources, result.handoffNote);
		if (sources.size) handoff.completed = { cwd: capture.cwd, sources };
	}
	options.onEvent?.({ kind: "done", result, ...(activityRunId && { activityRunId }) });
	return result;
}

function stopped(task: SubHarnessTask, options: RunSubHarnessOptions, error?: string): SubHarnessRunResult {
	const base = {
		harnessId: task.harnessId,
		phase: task.phase,
		task: task.harnessId === "agy" ? "[external task]" : task.task,
		turns: 0,
		usage: createEmptyUsage(),
		partialOutput: "",
		handoffNote: "",
	};
	const result: SubHarnessRunResult = error ? { ...base, kind: "failed", error } : { ...base, kind: "aborted" };
	options.onEvent?.({ kind: "done", result });
	return result;
}

/** Orchestrates single, parallel and phased-handoff invocations backed by a HarnessRegistry. */
export class SubHarnessRunner {
	private readonly registry: HarnessRegistry;
	private readonly sessionPool = new SubHarnessSessionPool();

	private readonly specialists: SpecialistSession;

	constructor(registry: HarnessRegistry, specialists = new SpecialistSession()) {
		this.registry = registry;
		this.specialists = specialists;
	}

	/** Dispose all warm resumable sub-harness sessions held by this runner. */
	disposeSessions(): void {
		this.sessionPool.disposeAll();
	}

	/** Execute an InvokeHarnessRequest (single, parallel, or phased chain). */
	async execute(request: InvokeHarnessRequest, options: RunSubHarnessOptions = {}): Promise<InvokeHarnessOutcome> {
		const signals = [this.specialists.signal];
		if (options.signal) signals.push(options.signal);
		// Capture the cancellation scope before workers start, including AGY tasks not yet queued.
		const agySignal = this.specialists.agySignal;
		return withParentBudget(options, async (child): Promise<InvokeHarnessOutcome> => {
			const options = { ...child, signal: AbortSignal.any(signals), agySignal };
			switch (request.kind) {
				case "single": {
					const res = await this.runTask(request.task, options);
					return { mode: "single", results: [res], usage: { ...res.usage } };
				}
				case "parallel":
					return this.runParallel(request.tasks, request.concurrency ?? DEFAULT_PARALLEL_CONCURRENCY, options);
				case "chain":
					return this.runChain(request.steps, options);
			}
		});
	}

	private async runTask(task: SubHarnessTask, options: InvocationOptions): Promise<SubHarnessRunResult> {
		const started = Date.now();
		const result = await this.executeTask(task, options);
		options.performance?.record(result, Date.now() - started);
		return result;
	}

	private async executeTask(
		request: SubHarnessTask,
		options: InvocationOptions,
		handoff?: PhaseHandoff,
		recovery: Recovery = {},
	): Promise<SubHarnessRunResult> {
		// Keep the admitted harness and approved text fixed across queue and confirmation waits.
		const task = { ...request };
		const signal = task.harnessId === "agy" ? AbortSignal.any([options.signal, options.agySignal]) : options.signal;
		const release = await this.specialists.acquire(task.harnessId, signal);
		try {
			const reject = (error?: string) => {
				recovery.blocked = true;
				return stopped(task, options, error);
			};
			if (signal.aborted) return reject();
			const spec = this.registry.get(task.harnessId);
			if (task.harnessId === "agy") {
				recovery.blocked = true;
				if (spec !== AGY_SUB_HARNESS) return reject("External AGY is unavailable in this registry.");
				return await this.executeAgy(task, options, signal);
			}
			if (this.specialists.mode === "only") return reject(ONLY_MESSAGE);
			if (!spec)
				return reject(
					`Unknown sub-harness "${task.harnessId}". Call list_harnesses to see available harnesses or create_harness to define one.`,
				);
			return await runRequest(
				spec,
				task.task,
				{
					...options,
					cwd: task.cwd ?? options.cwd,
					phase: task.phase ?? options.phase,
					sessionKey: task.sessionKey ?? options.sessionKey,
					sessionPool: options.sessionPool ?? this.sessionPool,
				},
				handoff,
				recovery,
			);
		} finally {
			release?.();
		}
	}

	private async executeAgy(
		task: SubHarnessTask,
		options: RunSubHarnessOptions,
		signal: AbortSignal,
	): Promise<SubHarnessRunResult> {
		const { agy, cwd } = options;
		const reject = (error?: string) => stopped(task, options, error);
		if (!agy || !cwd) return reject("AGY requires explicit authorization via /agy and invoke_harness.");
		if (task.cwd !== undefined || task.sessionKey !== undefined || options.sessionKey !== undefined) {
			return reject("AGY only accepts a fresh task in the current workspace. Omit cwd and sessionKey.");
		}
		const check = () => {
			if (agy.origin === "router" && this.specialists.mode === "off")
				return "AGY routing is off. Only the user can enable /agy on or /agy only.";
			const budget = options.routing?.remaining();
			if ((budget?.maxCostUsd ?? Infinity) !== Infinity || (budget?.maxTotalTokens ?? Infinity) !== Infinity) {
				return "AGY cannot enforce a finite session token or USD budget. No task sent.";
			}
			return agy.check();
		};
		const blocked = check() ?? checkAgyTask(task.task);
		if (blocked) return reject(blocked);
		const executable = findAgy(cwd);
		if (!executable) return reject(AGY_MISSING);
		try {
			const approved = await agy.confirm(
				"Run this external AGY task?",
				`${AGY_NOTICE}\nExecutable: ${executable}\nWorkspace: ${cwd}\nExact task:\n${task.task}`,
				signal,
			);
			if (signal.aborted) return reject();
			if (!approved) return reject("AGY permission denied. Stop; do not retry or substitute another specialist.");
			const reason = check();
			if (reason || findAgy(cwd) !== executable) return reject(reason ?? AGY_MISSING);
			const usage = createEmptyUsage();
			const base = { harnessId: "agy", task: task.task, phase: task.phase };
			const activityRunId = options.onActivity ? randomUUID() : undefined;
			options.onEvent?.({ kind: "start", ...base, ...(activityRunId && { activityRunId }) });
			const reply = await runAgy(executable, cwd, task.task, signal, usage);
			const details = { ...base, model: "external/agy", usage, turns: reply.turns ?? 0 };
			const result: SubHarnessRunResult = signal.aborted
				? { ...details, kind: "aborted", partialOutput: "", handoffNote: "" }
				: reply.kind === "failed"
					? { ...details, kind: "failed", partialOutput: "", handoffNote: "", error: reply.error }
					: { ...details, kind: "completed", output: reply.output, handoffNote: extractHandoffNote(reply.output) };
			options.onEvent?.({ kind: "done", result, ...(activityRunId && { activityRunId }) });
			return result;
		} catch {
			return reject(signal.aborted ? undefined : "AGY execution failed. Check the workspace before trying again.");
		}
	}

	private async runParallel(
		tasks: SubHarnessTask[],
		concurrency: number,
		options: InvocationOptions,
	): Promise<InvokeHarnessOutcome> {
		const limit = Math.max(1, Math.min(concurrency, tasks.length || 1));
		const results = new Array<SubHarnessRunResult>(tasks.length);
		let nextIndex = 0;

		const worker = async (): Promise<void> => {
			while (true) {
				const current = nextIndex;
				nextIndex += 1;
				if (current >= tasks.length) return;
				results[current] = await this.runTask(tasks[current], options);
			}
		};

		await Promise.all(Array.from({ length: limit }, () => worker()));

		const totalUsage = createEmptyUsage();
		for (const res of results) {
			addUsage(totalUsage, res.usage);
		}
		return { mode: "parallel", results, usage: totalUsage };
	}

	private async runChain(steps: SubHarnessTask[], options: InvocationOptions): Promise<InvokeHarnessOutcome> {
		const results: SubHarnessRunResult[] = [];
		const handoffHistory: Array<{ index: number; phase?: string; harnessId: string; handoffNote: string }> = [];
		const totalUsage = createEmptyUsage();
		let previousHandoff = "";
		let previousFullOutput = "";
		let previousSources: PhaseHandoff["previous"];

		for (let i = 0; i < steps.length; i++) {
			const step = steps[i];
			const allNotes = formatPhaseHandoffHistory(handoffHistory);
			// Never implicitly export earlier phase notes or expand placeholders into an external task.
			const { task, includesPreviousNote } =
				step.harnessId === "agy"
					? { task: step.task, includesPreviousNote: false }
					: resolvePhaseTask(step.task, previousHandoff, previousFullOutput, allNotes);
			const handoff: PhaseHandoff = { previous: includesPreviousNote ? previousSources : undefined };

			const phaseStarted = Date.now();
			const maxAttempts = 1 + Math.max(0, Math.floor(step.maxRetries ?? 0));
			let attempt = 0;
			let res: SubHarnessRunResult | undefined;
			const recovery: Recovery = {};

			while (attempt < maxAttempts) {
				attempt += 1;
				res = await this.executeTask({ ...step, task }, options, handoff, recovery);
				recovery.priorUsage = res.usage;
				if (res.kind !== "failed" || recovery.blocked || options.signal?.aborted) {
					break;
				}
			}

			if (!res) break;
			addUsage(totalUsage, res.usage);
			const finalPhaseResult: SubHarnessRunResult = {
				...res,
				attempts: attempt,
			};
			options.performance?.record(finalPhaseResult, Date.now() - phaseStarted);
			results.push(finalPhaseResult);
			if (finalPhaseResult.kind !== "completed") {
				break;
			}
			previousSources = handoff.completed ? { ...handoff.completed, phaseNumber: i + 1 } : undefined;
			previousHandoff = finalPhaseResult.handoffNote;
			previousFullOutput = finalPhaseResult.output;
			handoffHistory.push({
				index: i,
				phase: step.phase,
				harnessId: step.harnessId,
				handoffNote: finalPhaseResult.handoffNote,
			});
		}

		return { mode: "chain", results, usage: totalUsage };
	}
}
