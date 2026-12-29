export {
	AUDIT_RELATIVE_PATH,
	type AuditEntry,
	type AuditEventKind,
	appendAuditEntry,
	readAuditEntries,
} from "./audit.ts";
export type { BehaviorCheck, BehaviorObservation, BehaviorRuleId } from "./behavior-spec.ts";
export {
	BEHAVIOR_SPEC,
	checkBehaviorSpec,
	formatBehaviorSpecForPrompt,
	unfinishedWorkDisclosure,
} from "./behavior-spec.ts";
export {
	CheckpointManager,
	type GitCheckpoint,
	type RestoreCheckpointResult,
} from "./checkpoint.ts";
export {
	appendDecision,
	DECISIONS_RELATIVE_PATH,
	formatDecisionsForPrompt,
	type LoadDecisionsResult,
	loadDecisions,
} from "./decisions.ts";
export {
	createSuperHarnessExtension,
	formatUsageSummary,
	SUPER_HARNESS_DELETED_ENTRY,
	SUPER_HARNESS_SPEC_ENTRY,
	type SuperHarnessExtensionOptions,
} from "./extension.ts";
export {
	classifyProviderError,
	formatProviderHealthSummary,
	loadConfiguredFallbackModels,
	type ProviderFailureClass,
	type ProviderHealthState,
	ProviderHealthTracker,
	type ResolveFailoverOptions,
	resolveFailoverModel,
} from "./failover.ts";
export {
	formatFeatureMapForPrompt,
	type LoadFeatureMapResult,
	loadFeatureMap,
} from "./feature-map.ts";
export {
	applyNightshiftDockerCliArg,
	buildDockerRunArgs,
	createDockerNightshiftSandbox,
	type DockerExecRequest,
	type DockerExecResponse,
	type DockerExecutor,
	type DockerNightshiftSandboxOptions,
	isValidDockerImageRef,
	NIGHTSHIFT_DOCKER_IMAGE_ENV,
	NIGHTSHIFT_DOCKER_IMAGE_FLAG,
	type NightshiftDockerCliResult,
	resolveEnvDockerNightshiftSandbox,
	toContainerPath,
} from "./flow/docker-sandbox.ts";
export type {
	NightshiftSandbox,
	SandboxCheckResult,
	SandboxCommandResult,
} from "./flow/execute.ts";
export {
	ASK_FIRST_DENIED_REASON,
	checkTokenBudget,
	createPermissionGateExtension,
	createSubHarnessGuardrailsExtension,
	DEFAULT_ASK_FIRST_TOOLS,
	DEFAULT_MAX_TOOL_RESULT_CHARS,
	evaluatePermissionGate,
	evaluateQualityGate,
	type FirewallScreenResult,
	fitToolResult,
	isPathInsideWorkspace,
	measureMaxFunctionLines,
	measureMaxNestingDepth,
	type SubHarnessGuardrailsOptions,
	screenToolResult,
} from "./guardrails.ts";
export {
	extractHandoffNote,
	formatPhaseHandoffHistory,
	HANDOFF_NOTE_INSTRUCTION,
} from "./handoff.ts";
export {
	LYRA_VERSION,
	type LyraFooterState,
	type LyraHeaderState,
	renderLyraFooterLine,
	renderLyraFooterLines,
	renderLyraHeaderLines,
	renderLyraIdleLogoLines,
} from "./header.ts";
export {
	buildAuthorizationUrl,
	buildGenericOAuthProviderConfig,
	createGenericOAuthProviderExtension,
	exchangeAuthorizationCode,
	type GenericOAuthProviderConfig,
	generatePkcePair,
	loadOAuthProvidersFile,
	type PkcePair,
	refreshOAuthCredentials,
	registerGenericOAuthProviders,
} from "./oauth-provider.ts";
export {
	AGY_SUB_HARNESS,
	BROWSER_SUB_HARNESS,
	BUILTIN_SUB_HARNESSES,
	CODING_SUB_HARNESS,
	GENERAL_SUB_HARNESS,
	RESEARCH_SUB_HARNESS,
	REVIEWER_SUB_HARNESS,
	SECURITY_SUB_HARNESS,
	STATECHART_SUB_HARNESS,
	TRIAGE_SUB_HARNESS,
	VERIFY_SUB_HARNESS,
} from "./presets.ts";
export {
	HarnessRegistry,
	type HarnessRegistryDiagnostic,
	type HarnessRegistryOptions,
} from "./registry.ts";
export {
	addUsage,
	createEmptyUsage,
	type RunSubHarnessOptions,
	runSubHarness,
	SubHarnessRunner,
	SubHarnessSessionPool,
} from "./runner.ts";
export {
	applyBestPracticeDefaults,
	BUILTIN_BROWSER_TOOLS,
	BUILTIN_CODING_TOOLS,
	BUILTIN_READONLY_TOOLS,
	formatPermissionGate,
	formatToolLoadout,
	HARNESS_ID_PATTERN,
	resolveToolLoadout,
	SUB_HARNESS_DEFINITION_SCHEMA,
	type ValidateDefinitionOptions,
	validateSubHarnessDefinition,
} from "./schema.ts";
export {
	redactSecrets,
	type SecretRedactionResult,
} from "./secrets.ts";
export { type AgyMode, SpecialistSession } from "./specialists.ts";
export {
	formatStatechartReport,
	renderStatechartMermaid,
	validateStatechart,
} from "./statechart.ts";
export {
	auditHarnesses,
	formatHarnessAudit,
	type HarnessOverlapFinding,
	parseTriageDecision,
	runSwarm,
	type SwarmRunOutcome,
	type SwarmRunRequest,
} from "./swarm.ts";
export type {
	ContextPolicySpec,
	DecisionEntry,
	FeatureMapEntry,
	ForbiddenImportRule,
	HarnessModelTier,
	HarnessPersistScope,
	HarnessSource,
	InputFirewallMode,
	InputFirewallSpec,
	InvokeHarnessOutcome,
	InvokeHarnessRequest,
	ModelTierMap,
	PermissionGateSpec,
	QualityGateSpec,
	StatechartCheckResult,
	StatechartSpec,
	StatechartTransition,
	SubHarnessDefinition,
	SubHarnessEvent,
	SubHarnessRunResult,
	SubHarnessSpec,
	SubHarnessTask,
	SubHarnessUsage,
	SwarmTriageBucket,
	TokenBudgetSpec,
	ToolLoadoutPreset,
	ToolLoadoutSpec,
	ValidationResult,
} from "./types.ts";
export {
	type DetectedVerifyCommand,
	detectProjectVerification,
	formatDetectedVerifyForPrompt,
	type VerifyCommandKind,
} from "./verify-detect.ts";
