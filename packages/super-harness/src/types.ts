import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { CacheWarmingMode } from "@earendil-works/pi-coding-agent";

/** Model tier hint for cost-aware routing across sub-harnesses. */
export type HarnessModelTier = "fast" | "balanced" | "deep";

/** Optional mapping from logical tiers to concrete model IDs or provider/model specs. */
export interface ModelTierMap {
	fast?: string;
	balanced?: string;
	deep?: string;
}

/** Built-in tool loadout presets available to sub-harnesses. */
export type ToolLoadoutPreset = "coding" | "readonly" | "browser" | "none";

/** Explicit tool capability specification for a sub-harness. */
export type ToolLoadoutSpec = { kind: "preset"; preset: ToolLoadoutPreset } | { kind: "allowlist"; tools: string[] };

/** Directory-boundary import restriction (e.g. renderer must not import main). */
export interface ForbiddenImportRule {
	fromPathPattern: string;
	importPattern: string;
	message: string;
}

/** Deterministic anti-slop quality gate enforced on write/edit tool calls. */
export interface QualityGateSpec {
	/** Block creating unsolicited .md files (allows README.md, CHANGELOG.md, AGENTS.md, or allowlisted patterns). */
	blockUnsolicitedMarkdown?: boolean;
	/** Optional regex patterns for Markdown files explicitly allowed when blockUnsolicitedMarkdown is true. */
	allowedMarkdownPatterns?: string[];
	/** Block zero-delay timer workarounds (setTimeout(..., 0), requestAnimationFrame, requestIdleCallback). */
	blockZeroDelayTimers?: boolean;
	/** Block Python 2 idioms in .py files (explicit `(object)` base classes, `%`-style string formatting). */
	blockLegacyPythonIdioms?: boolean;
	/** Maximum allowed brace nesting depth in written/edited code before flagging complexity. */
	maxNestingDepth?: number;
	/** Maximum allowed lines for a single function/method body in written/edited code. */
	maxFunctionLines?: number;
	/** Enforce directory-boundary import restrictions with actionable diagnostics. */
	forbiddenImports?: ForbiddenImportRule[];
}

/** PROV-O-inspired provenance metadata: who produced an entity, via what activity, and from which inputs. */
export interface Provenance {
	agent: string;
	activity: string;
	inputs?: string[];
	recordedAt: string;
}

/** One architectural or product decision stored near the code in `.pi/decisions.json`. */
export interface DecisionEntry {
	id: string;
	title: string;
	decision: string;
	rationale: string;
	expectedPain: "low" | "medium" | "high";
	files?: string[];
	provenance?: Provenance;
	recordedAt: string;
}

/** One transition edge in a pstack-style user-facing statechart. */
export interface StatechartTransition {
	from: string;
	event: string;
	to: string;
	guard?: string;
}

/** Structured statechart model validated deterministically and rendered to Mermaid stateDiagram-v2. */
export interface StatechartSpec {
	name: string;
	initial: string;
	states: string[];
	terminalStates?: string[];
	transitions: StatechartTransition[];
	invariants?: string[];
}

/** Deterministic validation result for a StatechartSpec. */
export interface StatechartCheckResult {
	valid: boolean;
	errors: string[];
	unreachableStates: string[];
	deadEndStates: string[];
}

/** One user-facing feature entry in `.pi/feature-map.json`. */
export interface FeatureMapEntry {
	id: string;
	name: string;
	/** How a user reaches this feature (route, command, UI path). */
	userPath: string;
	/** Primary source files implementing this feature. */
	entryFiles: string[];
	/** Command or CLI invocation that verifies this feature works. */
	verifyCommand?: string;
	/** Concrete evidence proving the feature works (e.g. screenshot, test assertion, exit code). */
	proofCriteria: string;
}

/** Incoming tool-result prompt-injection firewall policy (Composio two-sided defense). */
export type InputFirewallMode = "flag" | "redact" | "block";

export interface InputFirewallSpec {
	enabled: boolean;
	mode?: InputFirewallMode;
	/** Optional additional regex patterns to treat as prompt-injection attempts. */
	extraPatterns?: string[];
}

/** Triage bucket produced by a swarm judge step. */
export type SwarmTriageBucket = "page_now" | "queue_review" | "clean_run" | "degraded";

/** Permission gate policy enforced on every tool call inside a sub-harness. */
export type PermissionGateSpec =
	| { kind: "allow_all" }
	| { kind: "readonly_only" }
	| {
			kind: "ask_first";
			/** Tool names requiring explicit confirmation. Default: write, edit, bash, powershell. */
			tools?: string[];
	  }
	| {
			kind: "block_destructive";
			blockedCommandPatterns?: string[];
			blockedPathPatterns?: string[];
	  };

/** Token and cost budget enforced live per sub-harness execution. */
export interface TokenBudgetSpec {
	maxTotalTokens?: number;
	maxCostUsd?: number;
}

/** Compaction, truncation, and prompt-cache rules applied to a sub-harness session. */
export interface ContextPolicySpec {
	compaction?: {
		enabled?: boolean;
		reserveTokens?: number;
		keepRecentTokens?: number;
	};
	cacheWarming?: CacheWarmingMode;
	/** Truncate individual tool results larger than this many characters at the source. */
	maxToolResultChars?: number;
}

/** Origin of a registered sub-harness definition. */
export type HarnessSource =
	| { kind: "builtin" }
	| { kind: "user"; path: string }
	| { kind: "project"; path: string }
	| { kind: "ephemeral"; createdBy: string; createdAt: string };

/** Persistence target when saving a sub-harness definition to disk. */
export type HarnessPersistScope = "user" | "project";

/** Serializable sub-harness definition (without runtime `source` metadata). */
export interface SubHarnessDefinition {
	id: string;
	name: string;
	description: string;
	domains: string[];
	systemPrompt: string;
	tools: ToolLoadoutSpec;
	model?: string;
	tier?: HarnessModelTier;
	thinkingLevel?: ThinkingLevel;
	skills?: string[];
	maxTurns?: number;
	permissionGate?: PermissionGateSpec;
	qualityGate?: QualityGateSpec;
	inputFirewall?: InputFirewallSpec;
	tokenBudget?: TokenBudgetSpec;
	contextPolicy?: ContextPolicySpec;
}

/** Registered sub-harness specification including its origin metadata. */
export interface SubHarnessSpec extends SubHarnessDefinition {
	source: HarnessSource;
}

/** Aggregated token and cost usage for a sub-harness run. */
export interface SubHarnessUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	totalTokens: number;
	/** Largest assistant prompt, including cache reads and writes. */
	peakPromptTokens?: number;
	/** UTF-16 code units across all tool result text, including errors. */
	toolTextChars?: number;
	/** Largest single result, summing its text parts. */
	peakToolTextChars?: number;
	/** Successful read calls, including repeats. */
	readCalls?: number;
	/** Successful reads of an exact path, offset and limit already read successfully in this attempt. */
	repeatedReads?: number;
}

/** Streaming lifecycle events emitted while a sub-harness executes. */
export type SubHarnessEvent =
	| { kind: "start"; harnessId: string; task: string; phase?: string; activityRunId?: string }
	| { kind: "text_delta"; harnessId: string; delta: string }
	| { kind: "tool_start"; harnessId: string; toolName: string; args: Record<string, unknown> }
	| { kind: "tool_blocked"; harnessId: string; toolName: string; reason: string }
	| { kind: "tool_injection_flagged"; harnessId: string; toolName: string; mode: InputFirewallMode; matches: string[] }
	| { kind: "tool_end"; harnessId: string; toolName: string; isError: boolean }
	| {
			kind: "turn_end";
			harnessId: string;
			turn: number;
			activityRunId?: string;
			metrics?: { totalTokens: number; cost: number };
	  }
	| { kind: "done"; result: SubHarnessRunResult; activityRunId?: string };

/** Outcome of running a single sub-harness. Interrupted shell effects need review even on completion. */
export type SubHarnessRunResult =
	| {
			kind: "completed";
			uncertainEffects?: boolean;
			harnessId: string;
			phase?: string;
			task: string;
			output: string;
			handoffNote: string;
			turns: number;
			attempts?: number;
			mixedModels?: boolean;
			usage: SubHarnessUsage;
			model?: string;
	  }
	| {
			kind: "failed";
			uncertainEffects?: boolean;
			harnessId: string;
			phase?: string;
			task: string;
			error: string;
			partialOutput: string;
			handoffNote: string;
			turns: number;
			attempts?: number;
			mixedModels?: boolean;
			usage: SubHarnessUsage;
			model?: string;
	  }
	| {
			kind: "aborted";
			uncertainEffects?: boolean;
			harnessId: string;
			phase?: string;
			task: string;
			partialOutput: string;
			handoffNote: string;
			turns: number;
			attempts?: number;
			mixedModels?: boolean;
			usage: SubHarnessUsage;
			model?: string;
	  };

/** A single task targeting a named sub-harness. */
export interface SubHarnessTask {
	harnessId: string;
	task: string;
	/** Optional phase label (e.g. "scout", "implement", "verify") used in phased handoffs. */
	phase?: string;
	/** Optional retries for this phase on failure (starts each retry with a fresh context). */
	maxRetries?: number;
	/** Optional key to keep this sub-harness session warm in memory across follow-up calls. */
	sessionKey?: string;
	cwd?: string;
}

/** Invocation mode for `invoke_harness`. */
export type InvokeHarnessRequest =
	| { kind: "single"; task: SubHarnessTask }
	| { kind: "parallel"; tasks: SubHarnessTask[]; concurrency?: number }
	| { kind: "chain"; steps: SubHarnessTask[] };

/** Result of an `invoke_harness` execution across one or more sub-harnesses. */
export interface InvokeHarnessOutcome {
	mode: "single" | "parallel" | "chain";
	results: SubHarnessRunResult[];
	/** At least one worker reported effects that need review before replay. */
	uncertainEffects?: boolean;
	usage: SubHarnessUsage;
}

/** Result of validating an unknown value against the sub-harness schema. */
export type ValidationResult<T> = { kind: "ok"; value: T } | { kind: "error"; errors: string[] };
