export {
	type ArchaeologyFinding,
	type AuditFrictionReport,
	analyzeAuditFriction,
	analyzeCapabilityDelta,
	type CapabilityDelta,
	CausalEvidenceTracker,
	type FrictionHotspot,
	formatAuditFrictionReport,
	formatCapabilityDelta,
	inspectFileArchaeology,
	registerAieGates,
} from "./aie-gates.ts";
export {
	appendFileAttachment,
	listAttachableFiles,
	registerAttachCommand,
} from "./attach.ts";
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
	buildCompilerContextPack,
	type CompilerDiagnostic,
	collectTscDiagnostics,
	type FileContextPack,
	formatCompilerContextPack,
	parseTscDiagnostics,
} from "./compiler-context.ts";
export {
	buildPresetContract,
	CONTRACTS_RELATIVE_PATH,
	type ContractPreset,
	compileSafeRegex,
	type DomainContractFile,
	type DomainRule,
	type DomainRuleMatch,
	type DomainTerm,
	evaluatePostTool,
	evaluatePreTool,
	formatGlossaryForPrompt,
	type LoadContractResult,
	loadContract,
	loadGlossaryForPrompt,
	type PostToolVerdict,
	type PreToolVerdict,
	registerDomainGuardrails,
} from "./contracts.ts";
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
export {
	executeSpeculative,
	type NightshiftSandbox,
	type SandboxCheckResult,
	type SandboxCommandResult,
} from "./flow/execute.ts";
export {
	applyNightshiftOsSandboxCliArg,
	buildDarwinSeatbeltProfile,
	buildLinuxBwrapArgs,
	createOsNightshiftSandbox,
	NIGHTSHIFT_OS_SANDBOX_ENV,
	NIGHTSHIFT_OS_SANDBOX_FLAG,
	type NightshiftOsSandboxCliResult,
	type OsNightshiftSandboxOptions,
	type OsSandboxExecRequest,
	type OsSandboxExecResponse,
	type OsSandboxExecutor,
	resolveEnvOsNightshiftSandbox,
} from "./flow/os-sandbox.ts";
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
	createHandoffPacket,
	formatHandoffPacket,
	HANDOFF_PACKET_RELATIVE_PATH,
	type HandoffPacketPayload,
	registerHandoffPacket,
	type SignedHandoffPacket,
	verifyHandoffPacket,
} from "./handoff-packet.ts";
export {
	type AblationRecommendation,
	compareHarnessAblation,
	formatHarnessAblation,
	type HarnessAblationResult,
	type HarnessRunMetrics,
} from "./harness-ablation.ts";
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
	checkLockedTestWrite,
	type LockedTestSnapshot,
	snapshotLockedTests,
	type TestTamperReport,
	verifyLockedTestsUnchanged,
} from "./immutable-contracts.ts";
export {
	classifyIntent,
	formatIntentPlan,
	type IntentContext,
	type IntentMode,
	type IntentPlan,
	type IntentRisk,
	registerIntentRouter,
} from "./intent-router.ts";
export {
	assertSafeForSync,
	createGitHubMemoryTransport,
	decryptSyncEvent,
	type EncryptedSyncEvent,
	encryptSyncEvent,
	type GitHubDeviceCodeResponse,
	hashRepoIdentity,
	LocalMemoryStore,
	type MemorySyncScope,
	type MemorySyncTransport,
	pollGitHubDeviceToken,
	recallSyncedMemories,
	registerMemorySync,
	type SyncConfig,
	type SyncedMemoryKind,
	type SyncedMemoryRecord,
	type SyncSummary,
	startGitHubDeviceFlow,
	syncMemory,
} from "./memory-sync.ts";
export {
	type CodeMutation,
	type MutationCheckResult,
	proposeSingleMutation,
	runMutationCheck,
} from "./mutation-check.ts";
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
	runSpeculativeBestOfN,
	type SpeculativeCandidateResult,
	type SpeculativeSelection,
	selectBestCandidate,
} from "./speculative.ts";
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
export {
	ThrashDetector,
	type ThrashGuardOptions,
	type ThrashVerdict,
} from "./thrash-guard.ts";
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
	Provenance,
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
