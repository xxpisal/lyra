import { randomUUID } from "node:crypto";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type Api,
	getSupportedThinkingLevels,
	isRetryableAssistantError,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai";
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
	shouldCompact,
	type ToolDefinition,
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
import { AGY_SUB_HARNESS, RESEARCH_SUB_HARNESS } from "./presets.ts";
import { reuseReadContext } from "./read-context.ts";
import { shellInterrupted } from "./recovery.ts";
import type { HarnessRegistry } from "./registry.ts";
import { type RequestRouting, routeRequests, unsafeFailure } from "./routing.ts";
import { BUILTIN_READONLY_TOOLS, resolveToolLoadout } from "./schema.ts";
import { agyAttemptFor, formatAgyTimeout, ONLY_MESSAGE, SpecialistSession } from "./specialists.ts";
import type {
	ContextPolicySpec,
	ForbiddenImportRule,
	HarnessModelTier,
	InputFirewallSpec,
	InvokeHarnessOutcome,
	InvokeHarnessRequest,
	ModelTierMap,
	PermissionGateSpec,
	QualityGateSpec,
	SubHarnessEvent,
	SubHarnessRunResult,
	SubHarnessSpec,
	SubHarnessTask,
	SubHarnessUsage,
	TokenBudgetSpec,
} from "./types.ts";
import {
	billedTokens,
	fitProviderOutput,
	measureContextPressure,
	planRequest,
	underPressure,
	WorkerProgress,
} from "./worker-budget.ts";
import type { UnfinishedStep } from "./worker-reports.ts";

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

export type WorkerDestination = Pick<Model<Api>, "provider" | "id" | "api" | "baseUrl">;

export interface RunSubHarnessOptions {
	/** Enforce fresh built-in research across the specialist queue wait. */
	inspectionOnly?: boolean;
	/** Per-harness physical destinations approved before queuing autonomous work. */
	approvedModels?: ReadonlyMap<string, WorkerDestination>;
	/** Working directory for the sub-harness session. Default: `process.cwd()`. */
	cwd?: string;
	/** Optional scoped per-run scratch directory where native workers may write temporary scripts. */
	scratchDir?: string;
	/** Global Pi agent directory. Default: `getAgentDir()`. */
	agentDir?: string;
	/** Shared ModelRuntime (auth + model catalog) from the parent session. */
	modelRuntime?: ModelRuntime;
	/** Trusted host hook for the operator's account selection when the worker creates its own runtime. */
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
	/**
	 * Strict sandboxed tool overrides (e.g. Docker-isolated /nightshift).
	 * Forces fresh in-memory sessions, disables extension discovery and skills, and
	 * fails closed if the sub-harness requests any tool not present here (no host fallback).
	 */
	sandboxTools?: readonly ToolDefinition[];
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

interface BudgetedOptions extends RunSubHarnessOptions {
	settle?: (tokens: number, usd: number) => string | undefined;
}

interface InvocationOptions extends BudgetedOptions {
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

function hasFiniteBudget(budget: TokenBudgetSpec | undefined): boolean {
	return (budget?.maxTotalTokens ?? Infinity) !== Infinity || (budget?.maxCostUsd ?? Infinity) !== Infinity;
}

export function sameDestination(a: WorkerDestination, b: WorkerDestination): boolean {
	return a.provider === b.provider && a.id === b.id && a.api === b.api && a.baseUrl === b.baseUrl;
}

/** Resolve tier and spec overrides exactly as at dispatch, without adaptive routing. */
export function resolveWorkerDestination(
	spec: SubHarnessSpec,
	options: RunSubHarnessOptions,
	routing: RequestRouting,
): Model<Api> | undefined {
	const model = resolveSpecModel(spec, "", { ...options, performance: undefined }, routing, undefined);
	if (!model || model.api === "pi-virtual") return;
	const available = options.modelRuntime?.getAvailableSnapshot() ?? options.modelRegistry?.getAvailable();
	if (!available?.some((candidate) => sameDestination(candidate, model))) return;
	if (routing.scopedModels?.length && !routing.scopedModels.some((item) => sameDestination(item.model, model))) return;
	return model;
}

function resolveSpecModel(
	spec: SubHarnessSpec,
	task: string,
	options: RunSubHarnessOptions,
	routing: RequestRouting,
	thinkingLevel: ThinkingLevel | undefined,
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
	if (!policy.enabled || routing.scopedModels?.length) return baseline;
	// The normalized prompt and output allowance aren't known until request admission.
	if (hasFiniteBudget(spec.tokenBudget) || hasFiniteBudget(routing.remaining())) return baseline;
	const candidates: Model<Api>[] = [baseline];
	for (const specifier of policy.models) {
		const approved = resolveFailoverModel({
			...policy,
			failedModel: baseline,
			availableModels: available,
			health,
			configuredFallbacks: [specifier],
			allowCrossProvider: false,
			thinkingLevel,
		});
		if (!approved) continue;
		if (!thinkingLevel) {
			// The SDK will choose a per-model or global default after selection.
			const settings = options.settingsManager;
			if (
				settings?.getModelThinkingLevel(baseline.provider, baseline.id) !==
				settings?.getModelThinkingLevel(approved.provider, approved.id)
			)
				continue;
			const supported = getSupportedThinkingLevels(approved);
			if (!getSupportedThinkingLevels(baseline).every((level) => supported.includes(level))) continue;
		}
		candidates.push(approved);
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
		compaction: {
			...base?.compaction,
			...contextPolicy?.compaction,
			...(base?.compaction?.enabled === false && { enabled: false }),
		},
		cacheWarming: contextPolicy?.cacheWarming ?? base?.cacheWarming,
	});
}

export interface PooledSessionConfig {
	modelKey: string;
	cwd: string;
	thinkingLevel: ThinkingLevel | undefined;
	systemPrompt: string;
	tools: readonly string[];
	skills: readonly string[] | undefined;
	permissionGate: PermissionGateSpec | undefined;
	qualityGate: QualityGateSpec | undefined;
	inputFirewall: InputFirewallSpec | undefined;
	contextPolicy: ContextPolicySpec | undefined;
}

function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function sameForbiddenImports(
	a: readonly ForbiddenImportRule[] | undefined,
	b: readonly ForbiddenImportRule[] | undefined,
): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (
			a[i].fromPathPattern !== b[i].fromPathPattern ||
			a[i].importPattern !== b[i].importPattern ||
			a[i].message !== b[i].message
		) {
			return false;
		}
	}
	return true;
}

function samePermissionGate(a: PermissionGateSpec | undefined, b: PermissionGateSpec | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.kind !== b.kind) return false;
	switch (a.kind) {
		case "allow_all":
		case "readonly_only":
			return true;
		case "ask_first":
			return b.kind === "ask_first" && sameStrings(a.tools, b.tools);
		case "block_destructive":
			return (
				b.kind === "block_destructive" &&
				sameStrings(a.blockedCommandPatterns, b.blockedCommandPatterns) &&
				sameStrings(a.blockedPathPatterns, b.blockedPathPatterns)
			);
	}
}

function sameQualityGate(a: QualityGateSpec | undefined, b: QualityGateSpec | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.blockUnsolicitedMarkdown === b.blockUnsolicitedMarkdown &&
		sameStrings(a.allowedMarkdownPatterns, b.allowedMarkdownPatterns) &&
		a.blockZeroDelayTimers === b.blockZeroDelayTimers &&
		a.blockLegacyPythonIdioms === b.blockLegacyPythonIdioms &&
		a.maxNestingDepth === b.maxNestingDepth &&
		a.maxFunctionLines === b.maxFunctionLines &&
		sameForbiddenImports(a.forbiddenImports, b.forbiddenImports)
	);
}

function sameInputFirewall(a: InputFirewallSpec | undefined, b: InputFirewallSpec | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.enabled === b.enabled && a.mode === b.mode && sameStrings(a.extraPatterns, b.extraPatterns);
}

function sameContextPolicy(a: ContextPolicySpec | undefined, b: ContextPolicySpec | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.cacheWarming === b.cacheWarming &&
		a.maxToolResultChars === b.maxToolResultChars &&
		a.compaction?.enabled === b.compaction?.enabled &&
		a.compaction?.reserveTokens === b.compaction?.reserveTokens &&
		a.compaction?.keepRecentTokens === b.compaction?.keepRecentTokens
	);
}

function sameSessionConfig(a: PooledSessionConfig, b: PooledSessionConfig): boolean {
	return (
		a.modelKey === b.modelKey &&
		a.cwd === b.cwd &&
		a.thinkingLevel === b.thinkingLevel &&
		a.systemPrompt === b.systemPrompt &&
		sameStrings(a.tools, b.tools) &&
		sameStrings(a.skills, b.skills) &&
		samePermissionGate(a.permissionGate, b.permissionGate) &&
		sameQualityGate(a.qualityGate, b.qualityGate) &&
		sameInputFirewall(a.inputFirewall, b.inputFirewall) &&
		sameContextPolicy(a.contextPolicy, b.contextPolicy)
	);
}

interface PooledSubHarnessSession {
	session: AgentSession;
	modelKey: string;
	cwd: string;
	config?: PooledSessionConfig;
}

const MAX_IDLE_SESSIONS = 8;
const MAX_EVICTED_HISTORY = 256;

/** In-memory pool of warm resumable sub-harness sessions keyed by `${harnessId}:${sessionKey}`. */
export class SubHarnessSessionPool {
	private readonly sessions = new Map<string, PooledSubHarnessSession>();
	private readonly locks = new Map<string, Promise<void>>();
	private readonly evicted = new Set<string>();

	private makeKey(harnessId: string, sessionKey: string): string {
		return `${harnessId}:${sessionKey}`;
	}

	/** Serialize concurrent access to the same `${harnessId}:${sessionKey}` across creation, prompting and cleanup. */
	async acquire(harnessId: string, sessionKey: string, signal?: AbortSignal): Promise<() => void> {
		const key = this.makeKey(harnessId, sessionKey);
		while (this.locks.has(key)) {
			if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
			const current = this.locks.get(key);
			if (!current) break;
			if (!signal) {
				await current;
				continue;
			}
			await new Promise<void>((resolveWait, rejectWait) => {
				const onAbort = () => rejectWait(signal.reason ?? new Error("Aborted"));
				signal.addEventListener("abort", onAbort, { once: true });
				void current.then(() => {
					signal.removeEventListener("abort", onAbort);
					resolveWait();
				});
			});
		}
		if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
		const { promise, resolve: releaseWaiters } = Promise.withResolvers<void>();
		this.locks.set(key, promise);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (this.locks.get(key) === promise) this.locks.delete(key);
			releaseWaiters();
		};
	}

	/** Return true once if `${harnessId}:${sessionKey}` was previously evicted by the idle cap. */
	consumeEvicted(harnessId: string, sessionKey: string): boolean {
		return this.evicted.delete(this.makeKey(harnessId, sessionKey));
	}

	/** Retrieve a warm session if it matches `modelKey`, `cwd`, and optional worker configuration. */
	get(
		harnessId: string,
		sessionKey: string,
		modelKey: string,
		cwd: string,
		config?: PooledSessionConfig,
	): AgentSession | undefined {
		const key = this.makeKey(harnessId, sessionKey);
		const entry = this.sessions.get(key);
		if (!entry) return undefined;
		const incompatible =
			entry.modelKey !== modelKey ||
			entry.cwd !== cwd ||
			(config !== undefined && entry.config !== undefined && !sameSessionConfig(entry.config, config));
		if (incompatible) {
			this.sessions.delete(key);
			if (!workerContexts.has(entry.session)) entry.session.dispose();
			return undefined;
		}
		this.sessions.delete(key);
		this.sessions.set(key, entry);
		return entry.session;
	}

	/** Store a warm session under `${harnessId}:${sessionKey}`, disposing any previous idle one. */
	set(
		harnessId: string,
		sessionKey: string,
		session: AgentSession,
		modelKey: string,
		cwd: string,
		config?: PooledSessionConfig,
	): void {
		const key = this.makeKey(harnessId, sessionKey);
		this.evicted.delete(key);
		const prev = this.sessions.get(key);
		if (prev && prev.session !== session && !workerContexts.has(prev.session)) {
			prev.session.dispose();
		}
		this.sessions.delete(key);
		this.sessions.set(key, { session, modelKey, cwd, config });
		this.trim();
	}

	/** Limit idle history without disposing a worker in the middle of a prompt. */
	trim(): void {
		if (this.sessions.size <= MAX_IDLE_SESSIONS) return;
		let idle = 0;
		for (const { session } of this.sessions.values()) {
			if (!workerContexts.has(session)) idle++;
		}
		for (const [key, { session }] of this.sessions) {
			if (idle <= MAX_IDLE_SESSIONS) break;
			if (workerContexts.has(session)) continue;
			this.sessions.delete(key);
			session.dispose();
			this.recordEvicted(key);
			idle--;
		}
	}

	private recordEvicted(key: string): void {
		this.evicted.delete(key);
		this.evicted.add(key);
		if (this.evicted.size <= MAX_EVICTED_HISTORY) return;
		const oldest = this.evicted.values().next().value;
		if (oldest !== undefined) this.evicted.delete(oldest);
	}

	/** Dispose and remove a single pooled session. */
	delete(harnessId: string, sessionKey: string): void {
		const key = this.makeKey(harnessId, sessionKey);
		this.evicted.delete(key);
		const entry = this.sessions.get(key);
		if (entry) {
			this.sessions.delete(key);
			if (!workerContexts.has(entry.session)) entry.session.dispose();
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
		this.evicted.clear();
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
interface Reservation {
	tokens: number;
	usd: number;
	spent: SubHarnessUsage;
}

const reservations = new WeakMap<RequestRouting["remaining"], Set<Reservation>>();

/** Include standalone workers such as council when admitting unrelated session commands. */
export function hasPendingWorkers(remaining: RequestRouting["remaining"]): boolean {
	return Boolean(reservations.get(remaining)?.size);
}

async function withParentBudget<T>(
	options: RunSubHarnessOptions,
	run: (child: BudgetedOptions) => Promise<T>,
): Promise<T> {
	const parent = options.routing;
	if (!parent) return run(options);
	const pending = reservations.get(parent.remaining) ?? new Set<Reservation>();
	reservations.set(parent.remaining, pending);
	const held = { tokens: 0, usd: 0, spent: createEmptyUsage() };
	pending.add(held);
	const routing: RequestRouting = {
		...parent,
		remaining() {
			const budget = parent.remaining();
			let maxTotalTokens = budget.maxTotalTokens ?? Infinity;
			let maxCostUsd = budget.maxCostUsd ?? Infinity;
			for (const entry of pending) {
				maxTotalTokens -= entry.tokens + entry.spent.totalTokens;
				maxCostUsd -= entry.usd + entry.spent.cost;
			}
			return { maxTotalTokens, maxCostUsd };
		},
		reserve(tokens, usd) {
			held.tokens += tokens;
			held.usd += usd;
		},
	};
	const settle = (tokens: number, usd: number) => {
		held.spent.totalTokens += tokens;
		held.spent.cost += usd;
		// Siblings can exceed their estimates after admission. Count actuals only, not in-flight holds.
		const spent = createEmptyUsage();
		for (const entry of pending) {
			spent.totalTokens += entry.spent.totalTokens;
			spent.cost += entry.spent.cost;
		}
		return checkTokenBudget(spent, parent.remaining());
	};
	try {
		return await run({ ...options, routing, settle });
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

// Track auto-created per-run scratch dirs so they are always removed on dispose.
const autoScratchDirs = new WeakMap<AgentSession, string>();

// Idle warming can outlive a prompt. Keep only the latest parent budget check for that timer.
const warmingBudgets = new WeakMap<AgentSession, RequestRouting["remaining"]>();

// A warm session keeps its hooks, but never the preceding task's measurements, callbacks, or limits.
const workerContexts = new WeakMap<
	AgentSession,
	{
		recovery: Recovery;
		interruptedTools: Set<string>;
		onEvent: RunSubHarnessOptions["onEvent"];
		confirm: RunSubHarnessOptions["confirm"];
		transform(messages: AgentMessage[]): AgentMessage[];
		preventSummary(): boolean;
	}
>();

interface Recovery {
	blocked?: boolean;
	uncertainEffects?: boolean;
	priorUsage?: SubHarnessUsage;
}

interface PhaseHandoff {
	previous?: PhaseSources & { phaseNumber: number };
	completed?: PhaseSources;
	remainingSteps?: readonly UnfinishedStep[];
}

// Warm hooks must not close over runRequest's prompt, event handlers or read history.
async function createWorkerSession(
	spec: SubHarnessSpec,
	cwd: string,
	agentDir: string,
	settingsManager: SettingsManager,
	model: Model<Api>,
	thinkingLevel: ThinkingLevel | undefined,
	resolvedTools: string[],
	{ accountProvider, modelRuntime, scratchDir }: RunSubHarnessOptions,
	sandboxTools?: ToolDefinition[],
): Promise<AgentSession> {
	let session: AgentSession | undefined;
	const extensionFactories: InlineExtension[] = [
		{
			name: `shell-effects:${spec.id}`,
			factory(pi) {
				pi.on("tool_call", (event) => {
					if (event.toolName !== "bash" && event.toolName !== "powershell") return;
					if (session && workerContexts.get(session)?.recovery.uncertainEffects) {
						return { block: true, reason: "Interrupted shell effects need review. Do not retry; hand off." };
					}
				});
				// Observe executed calls before guardrails can truncate or redact Pi's final status line.
				pi.on("tool_result", (event) => {
					if (!event.isError || (event.toolName !== "bash" && event.toolName !== "powershell")) return;
					const current = session && workerContexts.get(session);
					if (current && shellInterrupted(event)) {
						current.recovery.uncertainEffects = true;
						current.recovery.blocked = true;
						current.interruptedTools.add(event.toolCallId);
					}
				});
			},
		},
		{
			name: `guardrails:${spec.id}`,
			factory: createSubHarnessGuardrailsExtension({
				harnessId: spec.id,
				// Only sandbox operations can safely resolve worker paths and symlinks.
				cwd: sandboxTools ? undefined : cwd,
				allowedWriteRoots: sandboxTools || !scratchDir ? undefined : [scratchDir],
				permissionGate: spec.permissionGate,
				qualityGate: spec.qualityGate,
				inputFirewall: spec.inputFirewall,
				maxToolResultChars: spec.contextPolicy?.maxToolResultChars,
				confirm: (title, message) => {
					const activeConfirm = session && workerContexts.get(session)?.confirm;
					return activeConfirm ? activeConfirm(title, message) : Promise.resolve(false);
				},
				onBlocked: (toolName, reason) => {
					if (session) policyBlocks.add(session);

					if (!sandboxTools)
						appendAuditEntry(cwd, { kind: "tool_blocked", harnessId: spec.id, toolName, detail: reason });
					if (session)
						workerContexts
							.get(session)
							?.onEvent?.({ kind: "tool_blocked", harnessId: spec.id, toolName, reason });
				},
				onInjectionFlagged: (toolName, mode, matches) => {
					if (session && mode === "block") policyBlocks.add(session);
					if (!sandboxTools)
						appendAuditEntry(cwd, {
							kind: "injection_flagged",
							harnessId: spec.id,
							toolName,
							detail: `${mode}: ${matches.join(", ")}`,
						});
					if (session)
						workerContexts
							.get(session)
							?.onEvent?.({ kind: "tool_injection_flagged", harnessId: spec.id, toolName, mode, matches });
				},
				onSecretsRedacted: (toolName, kinds) => {
					if (!sandboxTools)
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

	if (accountProvider && !modelRuntime) {
		extensionFactories.push({ name: "lyra-accounts", factory: accountProvider });
	}

	extensionFactories.push({
		name: `read-context:${spec.id}`,
		factory(pi) {
			pi.on("context", (event) => {
				const messages = session && workerContexts.get(session)?.transform(event.messages);
				if (messages && messages !== event.messages) return { messages };
			});
			pi.on("cache_warming_decision", () => {
				const budget = session && warmingBudgets.get(session);
				if (!budget || hasFiniteBudget(budget())) return { action: "stop" };
			});
			// Pi summaries bypass sessionStream admission. Never spend outside a finite cap or replay overflow.
			pi.on("session_before_compact", (event) => {
				if (event.willRetry || (session && workerContexts.get(session)?.preventSummary())) return { cancel: true };
			});
		},
	});

	const effectiveSystemPrompt = `${spec.systemPrompt}${HANDOFF_NOTE_INSTRUCTION}`;
	// Even noExtensions resolves packages and reads prompts. Bootstrap our inline hooks
	// against empty roots without inherited package settings or checkout discovery.
	const emptyRoot = sandboxTools ? await mkdtemp(join(tmpdir(), "lyra-resources-")) : undefined;
	const resourceLoader = new DefaultResourceLoader({
		cwd: emptyRoot ?? cwd,
		agentDir: emptyRoot ?? agentDir,
		settingsManager: emptyRoot ? SettingsManager.inMemory() : settingsManager,
		noContextFiles: Boolean(emptyRoot),
		noExtensions: true,
		extensionFactories,
		noPromptTemplates: true,
		noThemes: true,
		noSkills: sandboxTools ? true : !(spec.skills && spec.skills.length > 0),
		additionalSkillPaths: sandboxTools ? undefined : spec.skills,
		systemPromptOverride: () => effectiveSystemPrompt,
	});
	try {
		await resourceLoader.reload();
		if (sandboxTools) {
			const loaded = resourceLoader.getExtensions();
			if (loaded.errors.length || loaded.extensions.length !== extensionFactories.length) {
				throw new Error("Sandbox worker hooks failed to load");
			}
		}
	} finally {
		if (emptyRoot) await rmdir(emptyRoot);
	}

	const created = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime,
		model,
		thinkingLevel,
		...(resolvedTools.length === 0
			? { noTools: "all" as const }
			: sandboxTools
				? { noTools: "builtin" as const, tools: resolvedTools, customTools: sandboxTools }
				: { tools: resolvedTools }),
		resourceLoader,
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager,
	});
	session = created.session;

	try {
		if (sandboxTools) {
			// The SDK reports session_start errors without rejecting. Never fall back to another login
			// or expose the provider's error text to the worker.
			let startupFailed = false;
			await session.bindExtensions({
				onError() {
					startupFailed = true;
				},
			});
			if (startupFailed) throw new Error("Sandbox worker hooks failed to start");
			verifySandboxBindings(session, sandboxTools);
		} else {
			await session.bindExtensions({});
		}
		return session;
	} catch (error) {
		session.dispose();
		throw error;
	}
}

function verifySandboxBindings(session: AgentSession, tools: ToolDefinition[]): void {
	// SDK custom tools can mask same-name extension registrations in the session registry.
	if (session.extensionRunner.getAllRegisteredTools().length) throw new Error("Unexpected sandbox extension tools");
	// noTools changes SDK defaults, not the registry. Check identity after all hooks bind.
	const active = new Set(session.getActiveToolNames());
	if (session.getAllTools().length !== tools.length || active.size !== tools.length) {
		throw new Error("Unexpected sandbox tool registry");
	}
	for (const tool of tools) {
		if (!active.has(tool.name) || session.getToolDefinition(tool.name) !== tool) {
			throw new Error(`Sandbox tool binding failed for ${tool.name}; refusing host tool fallback`);
		}
	}
}

async function runRequest(
	spec: SubHarnessSpec,
	task: string,
	options: BudgetedOptions,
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
	const inherited = resolveThinkingLevel(spec, options.defaultThinkingLevel);
	const adapted =
		pinnedThinkingLevel() || spec.thinkingLevel ? { level: inherited, task } : adaptThinkingLevel(task, inherited);
	const thinkingLevel = adapted.level;
	const approved = options.approvedModels?.get(spec.id);
	const model = options.approvedModels
		? resolveWorkerDestination(spec, options, routing)
		: resolveSpecModel(spec, task, options, routing, thinkingLevel);
	if (!model || (options.approvedModels && (!routing.pinned || !approved || !sameDestination(model, approved)))) {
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
	task = adapted.task;
	const resolvedTools = resolveToolLoadout(spec.tools);
	let matchedSandboxTools: ToolDefinition[] | undefined;
	if (options.sandboxTools !== undefined) {
		const sandboxByName = new Map<string, ToolDefinition>();
		for (const tool of options.sandboxTools) {
			if (!tool.name.trim() || sandboxByName.has(tool.name)) {
				recovery.blocked = true;
				const failed: SubHarnessRunResult = {
					kind: "failed",
					harnessId: spec.id,
					...(options.phase ? { phase: options.phase } : {}),
					task,
					error: `Invalid sandbox tool configuration: duplicate or empty tool name "${tool.name}".`,
					partialOutput: "",
					handoffNote: "",
					turns: 0,
					usage,
				};
				options.onEvent?.({ kind: "done", result: failed });
				return failed;
			}
			sandboxByName.set(tool.name, tool);
		}
		const unsupported = resolvedTools.filter(
			(toolName) =>
				toolName.includes("*") ||
				toolName.startsWith("+") ||
				toolName.startsWith("-") ||
				!sandboxByName.has(toolName),
		);
		if (unsupported.length > 0) {
			recovery.blocked = true;
			const failed: SubHarnessRunResult = {
				kind: "failed",
				harnessId: spec.id,
				...(options.phase ? { phase: options.phase } : {}),
				task,
				error: `Sandboxed execution does not support tool(s): ${unsupported.join(", ")}; refusing host tool fallback.`,
				partialOutput: "",
				handoffNote: "",
				turns: 0,
				usage,
			};
			options.onEvent?.({ kind: "done", result: failed });
			return failed;
		}
		matchedSandboxTools = resolvedTools.map((toolName) => sandboxByName.get(toolName)!);
	}
	const capture: PhaseSources | undefined =
		!matchedSandboxTools && handoff && canCheckHandoffSources(spec, resolvedTools, cwd)
			? { cwd: resolve(cwd), sources: new Map() }
			: undefined;
	const modelKey = `${model.provider}/${model.id}`;
	const usePool = Boolean(!matchedSandboxTools && options.sessionKey && options.sessionPool);
	const poolConfig: PooledSessionConfig = {
		modelKey,
		cwd,
		thinkingLevel,
		systemPrompt: spec.systemPrompt,
		tools: resolvedTools,
		skills: spec.skills,
		permissionGate: spec.permissionGate,
		qualityGate: spec.qualityGate,
		inputFirewall: spec.inputFirewall,
		contextPolicy: spec.contextPolicy,
	};

	let releasePoolKey: (() => void) | undefined;
	if (usePool && options.sessionKey && options.sessionPool) {
		try {
			releasePoolKey = await options.sessionPool.acquire(spec.id, options.sessionKey, options.signal);
		} catch {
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
	}

	let session: AgentSession | undefined;
	try {
		if (usePool && options.sessionKey && options.sessionPool) {
			session = options.sessionPool.get(spec.id, options.sessionKey, modelKey, cwd, poolConfig);
			if (!session && options.sessionPool.consumeEvicted(spec.id, options.sessionKey)) {
				recovery.blocked = true;
				const error =
					`Warm session "${options.sessionKey}" for "${spec.id}" was evicted from the idle session pool ` +
					`(limit ${MAX_IDLE_SESSIONS}) and its prior conversation history was lost. ` +
					`Restate the required context before retrying or use a new sessionKey.`;
				routing.notify(error);
				const failed: SubHarnessRunResult = {
					kind: "failed",
					harnessId: spec.id,
					...(options.phase ? { phase: options.phase } : {}),
					task,
					error,
					partialOutput: "",
					handoffNote: "",
					turns: 0,
					usage,
				};
				releasePoolKey?.();
				options.onEvent?.({ kind: "done", result: failed });
				return failed;
			}
		}

		let autoScratchDir: string | undefined;
		if (!session) {
			if (
				!usePool &&
				!matchedSandboxTools &&
				!options.scratchDir &&
				(resolvedTools.includes("write") || resolvedTools.includes("edit"))
			) {
				autoScratchDir = await mkdtemp(join(tmpdir(), "lyra-scratch-"));
			}
			session = await createWorkerSession(
				spec,
				cwd,
				agentDir,
				settingsManager,
				model,
				thinkingLevel,
				resolvedTools,
				autoScratchDir ? { ...options, scratchDir: autoScratchDir } : options,
				matchedSandboxTools,
			);

			if (usePool && options.sessionKey && options.sessionPool) {
				options.sessionPool.set(spec.id, options.sessionKey, session, modelKey, cwd, poolConfig);
			}
		}
		// Attach cleanup reference on the session object when auto-created so finally always removes it.
		if (autoScratchDir) autoScratchDirs.set(session, autoScratchDir);
	} catch (error) {
		releasePoolKey?.();
		if (matchedSandboxTools) {
			recovery.blocked = true;
			return stopped(
				{ harnessId: spec.id, task, phase: options.phase },
				options,
				`Sandbox session initialization failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		throw error;
	}

	const readHistory: ReadHistory = new Map();
	let turns = 0;
	let partialOutput = "";
	let assistantText = "";
	const progress = new WorkerProgress();
	const interruptedTools = new Set<string>();
	let lastUsage: Usage | undefined;
	let lastModel: Model<Api> = model;
	let cancelled = false;
	let maxTurnsExceeded = false;
	let budgetError: string | undefined;
	let lastErrorMessage: string | undefined;
	let terminal = false;
	let modelName = modelKey;
	let mixedModels = false;
	const charge = (delta: Usage) => {
		const promptTokens = delta.input + delta.cacheRead + delta.cacheWrite;
		lastUsage = delta;
		const totalTokens = billedTokens(delta);
		addUsage(usage, {
			...delta,
			totalTokens,
			cost: delta.cost.total,
			peakPromptTokens: promptTokens,
		});
		return options.settle?.(totalTokens, delta.cost.total);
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
	let provisionalTokens = 0;
	let provisionalUsd = 0;
	let warned = false;
	let limitedOutput = false;
	let omittedTokens = 0;
	const compaction = settingsManager.getCompactionSettings(model);
	// Warming bypasses sessionStream. Reconcile pooled timers before prompting, even if admission fails.
	const warming = routing.pinned || hasFiniteBudget(remaining()) ? "off" : settingsManager.getCacheWarmingMode();
	if (warming === "off") warmingBudgets.delete(session);
	else warmingBudgets.set(session, routing.remaining);
	if (session.settingsManager.getCacheWarmingMode() !== warming) session.setCacheWarmingMode(warming);
	workerContexts.set(session, {
		recovery,
		interruptedTools,
		onEvent: options.onEvent,
		confirm: options.confirm,
		preventSummary() {
			return !!routing.pinned || !compaction.enabled || hasFiniteBudget(remaining());
		},
		transform(messages) {
			const pressure = underPressure(remaining(), lastUsage);
			let output = messages;
			if (compaction.enabled && resolvedTools.includes("read")) {
				output = reuseReadContext(messages, () => {
					if (pressure) return true;
					let tokens = 0;
					for (const message of messages) {
						tokens += estimateTokens(message);
						if (tokens > compaction.keepRecentTokens || shouldCompact(tokens, model.contextWindow, compaction))
							return true;
					}
					return false;
				});
			}
			if (!pressure || !turns) return output;
			if (!warned) {
				warned = true;
				routing.notify(`${spec.id}: budget pressure including cached input. Finish with a handoff; check /budget.`);
			}
			return [
				...output,
				{
					role: "user",
					timestamp: Date.now(),
					content:
						"Worker budget pressure. Finish now without more tools. Hand off observed work, evidence, and unknowns; do not claim unverified success.",
				},
			];
		},
	});
	function reserveAttempt(tokens: number, usd: number) {
		routing.reserve?.(tokens - provisionalTokens, usd - provisionalUsd);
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
					maxTotalTokens:
						Math.min(
							(budget.maxTotalTokens ?? Infinity) + provisionalTokens,
							(spec.tokenBudget?.maxTotalTokens ?? Infinity) - usage.totalTokens,
						) - omittedTokens,
					maxCostUsd: Math.min(
						(budget.maxCostUsd ?? Infinity) + provisionalUsd,
						(spec.tokenBudget?.maxCostUsd ?? Infinity) - usage.cost,
					),
				};
			},
			reserve(tokens, usd) {
				// Every request replacement reserves here, even a preemptive cooldown switch.
				mixedModels = true;
				reserveAttempt(tokens + omittedTokens, usd);
			},
		},
		{
			charge(actual) {
				// Routing included the failed primary in the replacement hold. Move it to actuals once.
				reserveAttempt(provisionalTokens - billedTokens(actual), provisionalUsd - actual.cost.total);
				charge(actual);
			},
			// Release unused capacity immediately, before siblings choose a replacement.
			settlePrimary: (actual) => {
				// Routing deducts the provider total when testing and reserving a replacement.
				omittedTokens = billedTokens(actual) - actual.totalTokens;
				reserveAttempt(actual.totalTokens + omittedTokens, actual.cost.total);
			},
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
		if (approved && !sameDestination(args[0], approved))
			throw new Error("Worker destination changed after confirmation");
		const available = remaining();
		budgetError = checkRequestBudget(available);
		if (budgetError) throw new Error(budgetError);
		omittedTokens = 0;
		limitedOutput = false;
		if (available.maxTotalTokens === Infinity && available.maxCostUsd === Infinity) return route(...args);
		const [source, context, request, stream] = args;
		const input = context.messages.reduce((sum, message) => sum + estimateTokens(message) + 8, 0);
		const output = request.maxTokens ?? source.maxTokens;
		const plan = planRequest(source, input, output, available, lastUsage);
		if (plan.error) {
			budgetError = plan.error;
			throw new Error(budgetError);
		}
		const parent = routing.remaining();
		const tokens = parent.maxTotalTokens ?? Infinity;
		const usd = parent.maxCostUsd ?? Infinity;
		if (tokens !== Infinity || usd !== Infinity) {
			reserveAttempt(
				tokens === Infinity ? 0 : Math.min(tokens, plan.input + output),
				usd === Infinity ? 0 : Math.min(usd, plan.cost),
			);
		}
		return route(source, context, request, (target, attempt) => {
			// Routing reserves the full original output for a replacement, even when the primary was clipped.
			const primary = target.provider === source.provider && target.id === source.id;
			const fit = fitProviderOutput(target, context, attempt, primary ? plan.output : output);
			if (fit.kind === "blocked") {
				budgetError = fit.error;
				reserveAttempt(0, 0);
				throw new Error(budgetError);
			}
			limitedOutput = fit.maxTokens < output;
			return stream(target, limitedOutput ? { ...attempt, maxTokens: fit.maxTokens } : attempt);
		});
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
			case "message_end":
				if (event.message.role === "assistant") {
					assistantText = event.message.content
						.map((part) => (part.type === "text" ? part.text : ""))
						.join("")
						.trim();
				}
				break;
			case "tool_execution_start":
				progress.start(event.toolCallId, event.toolName, event.args);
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
			case "tool_execution_end": {
				const interrupted =
					interruptedTools.delete(event.toolCallId) ||
					(event.isError &&
						(event.toolName === "bash" || event.toolName === "powershell") &&
						shellInterrupted(event.result));
				progress.end(event.toolName, event.isError, {
					toolCallId: event.toolCallId,
					result: event.result,
					interrupted,
				});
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
			}
			case "turn_end": {
				// The SDK emits a synthetic error turn when admission rejects a request.
				if (budgetError) break;
				turns += 1;
				recordToolUsage(event, usage, readHistory, capture?.sources);
				let parentError: string | undefined;
				if (event.message.role === "assistant") {
					reserveAttempt(0, 0);
					parentError = charge(event.message.usage);
					modelName = `${event.message.provider}/${event.message.model}`;
					lastModel = registry.find(event.message.provider, event.message.model) ?? lastModel;
					if (modelName !== modelKey) mixedModels = true;
					if (event.message.stopReason === "aborted") cancelled = true;
					lastErrorMessage = undefined;
					if (event.message.stopReason === "error") {
						lastErrorMessage = event.message.errorMessage ?? "Model returned an error response";
						// Never replay a phase after output or let the SDK retry after an interrupted shell.
						if (!terminal && unsafeFailure(event.message)) recovery.blocked = true;
						if ((terminal || recovery.uncertainEffects) && isRetryableAssistantError(event.message))
							void session.abort();
					}
				}
				options.onEvent?.({
					kind: "turn_end",
					harnessId: spec.id,
					turn: turns,
					...(activityRunId && { activityRunId, metrics: { totalTokens: usage.totalTokens, cost: usage.cost } }),
				});

				const clipped =
					limitedOutput && event.message.role === "assistant" && event.message.stopReason === "length";
				const exceeded =
					checkTokenBudget(usage, spec.tokenBudget) ??
					parentError ??
					(clipped ? "Budget-limited output ended before completion" : undefined);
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

	let result: SubHarnessRunResult;
	try {
		options.onEvent?.({
			kind: "start",
			...(activityRunId && { activityRunId }),
			harnessId: spec.id,
			task,
			...(options.phase ? { phase: options.phase } : {}),
		});
		try {
			const previous = handoff?.previous;
			let prompt = task;
			if (previous && previous.cwd === capture?.cwd) {
				const status = await describeHandoffSources(previous.cwd, previous.sources);
				if (status) prompt += `\n\nPhase ${previous.phaseNumber} only; earlier notes are unchecked.\n${status}`;
			}
			if (options.signal?.aborted) throw options.signal.reason;
			if (options.inspectionOnly) {
				const allowed = new Set<string>(BUILTIN_READONLY_TOOLS);
				const tools = session.getAllTools();
				if (
					session.getActiveToolNames().some((name) => {
						const tool = tools.find((item) => item.name === name);
						return !allowed.has(name) || tool?.sourceInfo.source !== "builtin" || tool.reachesTools;
					})
				)
					throw new Error("Unexpected tools in read-only research.");
			}
			await session.prompt(prompt, { expandPromptTemplates: !matchedSandboxTools });
		} catch (error) {
			lastErrorMessage = error instanceof Error ? error.message : String(error);
		}
		const details = {
			harnessId: spec.id,
			...(options.phase ? { phase: options.phase } : {}),
			task,
			turns,
			usage,
			model: modelName,
			...(recovery.uncertainEffects && { uncertainEffects: true }),
		};
		const incomplete = () => {
			const text = assistantText || partialOutput;
			return { ...details, partialOutput: text, handoffNote: extractHandoffNote(text) };
		};

		if (options.signal?.aborted || (cancelled && budgetError === undefined && !maxTurnsExceeded)) {
			result = { kind: "aborted", ...incomplete() };
		} else if (budgetError !== undefined) {
			const profile = formatContextProfile(usage);
			result = {
				kind: "failed",
				...incomplete(),
				error:
					`Sub-harness "${spec.id}": ${budgetError}; cumulative usage: input=${usage.input}, output=${usage.output}, ` +
					`cache reads=${usage.cacheRead}, cache writes=${usage.cacheWrite}, cost=$${usage.cost}; ` +
					`current attempt turns=${turns}${profile ? `; ${profile}` : ""}. ${unfinishedWorkDisclosure()}`,
			};
		} else if (maxTurnsExceeded) {
			result = {
				kind: "failed",
				...incomplete(),
				error: `Sub-harness "${spec.id}" reached maxTurns limit (${spec.maxTurns})`,
			};
		} else if (lastErrorMessage !== undefined) {
			result = { kind: "failed", ...incomplete(), error: lastErrorMessage };
		} else {
			// Stream deltas can include claims from earlier tool turns, even when the final reply is empty.
			result = {
				kind: "completed",
				...details,
				output: assistantText,
				handoffNote: extractHandoffNote(assistantText),
			};
		}
		if (result.kind === "aborted" || budgetError || maxTurnsExceeded) {
			const reason = result.kind === "aborted" ? "interrupted" : budgetError ? "budget limit" : "turn limit";
			const activeCompaction = lastModel === model ? compaction : settingsManager.getCompactionSettings(lastModel);
			const contextPressure = measureContextPressure(lastModel, lastUsage, activeCompaction.reserveTokens);
			result.handoffNote = progress.handoff(reason, turns, usage, result.handoffNote, {
				contextPressure,
				remainingSteps: handoff?.remainingSteps,
			});
		}
	} finally {
		workerContexts.delete(session);
		if (warming !== "idle") warmingBudgets.delete(session);
		registry.sessionStream = undefined;
		if (
			policyBlocks.delete(session) ||
			assistantText ||
			partialOutput ||
			cancelled ||
			budgetError !== undefined ||
			maxTurnsExceeded
		) {
			recovery.blocked = true;
		}
		unsubscribe();
		options.signal?.removeEventListener("abort", onAbort);
		if (!usePool) {
			session.dispose();
			const scratch = autoScratchDirs.get(session);
			if (scratch) {
				autoScratchDirs.delete(session);
				await rm(scratch, { recursive: true, force: true }).catch(() => {});
			}
		} else if (options.signal?.aborted && options.sessionKey && options.sessionPool) {
			options.sessionPool.delete(spec.id, options.sessionKey);
		} else {
			options.sessionPool?.trim();
		}
		releasePoolKey?.();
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
	if (mixedModels) result.mixedModels = true;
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

function aggregate(mode: InvokeHarnessOutcome["mode"], results: SubHarnessRunResult[]): InvokeHarnessOutcome {
	const outcome: InvokeHarnessOutcome = { mode, results, usage: createEmptyUsage() };
	for (const result of results) {
		addUsage(outcome.usage, result.usage);
		if (result.uncertainEffects) outcome.uncertainEffects = true;
	}
	return outcome;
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
				case "single":
					return aggregate("single", [await this.runTask(request.task, options)]);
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
			if (
				options.inspectionOnly &&
				(spec !== RESEARCH_SUB_HARNESS ||
					spec.permissionGate?.kind !== "readonly_only" ||
					spec.tools.kind !== "preset" ||
					spec.tools.preset !== "readonly" ||
					options.sandboxTools ||
					task.sessionKey ||
					task.cwd)
			) {
				return reject("Read-only research is unavailable. Check the active harness definition.");
			}
			if (task.harnessId === "agy") {
				recovery.blocked = true;
				if (options.sandboxTools) return reject("External AGY is forbidden in sandboxed sessions.");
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
		const attempt = agyAttemptFor(signal);
		if (!attempt) return reject("AGY requires an exclusive session permit.");
		const executable = findAgy(cwd);
		if (!executable) return reject(AGY_MISSING);
		try {
			const approved = await agy.confirm(
				"Run this external AGY task?",
				`${AGY_NOTICE}\nExecutable: ${executable}\nWorkspace: ${cwd}\nActivity: ${attempt.state}. Wall timeout: ${formatAgyTimeout(attempt.timeoutMs)}. Use /agy cancel to stop.\nExact task:\n${task.task}`,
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

		return aggregate("parallel", results);
	}

	private async runChain(steps: SubHarnessTask[], options: InvocationOptions): Promise<InvokeHarnessOutcome> {
		const results: SubHarnessRunResult[] = [];
		const handoffHistory: Array<{ index: number; phase?: string; harnessId: string; handoffNote: string }> = [];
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
			const remainingSteps: UnfinishedStep[] = steps.slice(i + 1).map((nextStep, offset) => {
				const phaseNum = i + 2 + offset;
				const target = nextStep.phase ? `${nextStep.phase} (${nextStep.harnessId})` : nextStep.harnessId;
				return { kind: "remaining_phase", label: `phase ${phaseNum}: ${target}` };
			});
			const handoff: PhaseHandoff = {
				previous: includesPreviousNote ? previousSources : undefined,
				...(remainingSteps.length > 0 ? { remainingSteps } : {}),
			};

			const phaseStarted = Date.now();
			const maxAttempts = 1 + Math.max(0, Math.floor(step.maxRetries ?? 0));
			let attempt = 0;
			let res: SubHarnessRunResult | undefined;
			const recovery: Recovery = {};

			while (attempt < maxAttempts) {
				attempt += 1;
				res = await this.executeTask({ ...step, task }, options, handoff, recovery);
				recovery.priorUsage = res.usage;
				if (res.kind !== "failed" || res.uncertainEffects || recovery.blocked || options.signal?.aborted) {
					break;
				}
			}

			if (!res) break;
			const finalPhaseResult: SubHarnessRunResult = {
				...res,
				attempts: attempt,
			};
			options.performance?.record(finalPhaseResult, Date.now() - phaseStarted);
			results.push(finalPhaseResult);
			// A final answer cannot reconcile interrupted shell effects. Leave that to explicit review.
			if (finalPhaseResult.kind !== "completed" || finalPhaseResult.uncertainEffects) {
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

		return aggregate("chain", results);
	}
}
