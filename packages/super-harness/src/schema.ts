import { arr, bool, compile, int, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import type {
	InputFirewallSpec,
	PermissionGateSpec,
	SubHarnessDefinition,
	ToolLoadoutSpec,
	ValidationResult,
} from "./types.ts";

/** Valid slug pattern for sub-harness IDs (safe for filenames and CLI arguments). */
export const HARNESS_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/** Built-in Pi tool names that sub-harnesses may reference. */
export const BUILTIN_CODING_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"] as const;
export const BUILTIN_READONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
export const BUILTIN_BROWSER_TOOLS = ["mcp__*browser*", "mcp__*chrome*", "mcp__*playwright*", "read"] as const;

const MODEL_TIER_SCHEMA = union([lit("fast"), lit("balanced"), lit("deep")]);

const THINKING_LEVEL_SCHEMA = union([lit("off"), lit("minimal"), lit("low"), lit("medium"), lit("high"), lit("xhigh")]);

const TOOL_LOADOUT_SCHEMA = union([
	obj({
		kind: lit("preset"),
		preset: union([lit("coding"), lit("readonly"), lit("browser"), lit("none")]),
	}),
	obj({
		kind: lit("allowlist"),
		tools: arr(str({ minLength: 1 })),
	}),
]);

const PERMISSION_GATE_SCHEMA = union([
	obj({ kind: lit("allow_all") }),
	obj({ kind: lit("readonly_only") }),
	obj({
		kind: lit("ask_first"),
		tools: opt(arr(str({ minLength: 1 }))),
	}),
	obj({
		kind: lit("block_destructive"),
		blockedCommandPatterns: opt(arr(str({ minLength: 1 }))),
		blockedPathPatterns: opt(arr(str({ minLength: 1 }))),
	}),
]);

const FORBIDDEN_IMPORT_RULE_SCHEMA = obj({
	fromPathPattern: str({ minLength: 1 }),
	importPattern: str({ minLength: 1 }),
	message: str({ minLength: 1 }),
});

const QUALITY_GATE_SCHEMA = obj({
	blockUnsolicitedMarkdown: opt(bool()),
	allowedMarkdownPatterns: opt(arr(str({ minLength: 1 }))),
	blockZeroDelayTimers: opt(bool()),
	blockLegacyPythonIdioms: opt(bool()),
	maxNestingDepth: opt(int({ minimum: 2, maximum: 20 })),
	maxFunctionLines: opt(int({ minimum: 10, maximum: 500 })),
	forbiddenImports: opt(arr(FORBIDDEN_IMPORT_RULE_SCHEMA)),
});

const INPUT_FIREWALL_SCHEMA = obj({
	enabled: bool(),
	mode: opt(union([lit("flag"), lit("redact"), lit("block")])),
	extraPatterns: opt(arr(str({ minLength: 1 }))),
});

const TOKEN_BUDGET_SCHEMA = obj({
	maxTotalTokens: opt(int({ minimum: 100 })),
	maxCostUsd: opt(num({ minimum: 0 })),
});

const CONTEXT_POLICY_SCHEMA = obj({
	compaction: opt(
		obj({
			enabled: opt(bool()),
			reserveTokens: opt(int({ minimum: 0 })),
			keepRecentTokens: opt(int({ minimum: 0 })),
		}),
	),
	cacheWarming: opt(union([lit("off"), lit("streaming"), lit("idle")])),
	maxToolResultChars: opt(int({ minimum: 200 })),
});

export const SUB_HARNESS_DEFINITION_SCHEMA = obj({
	id: str({ minLength: 1, maxLength: 64 }),
	name: str({ minLength: 1, maxLength: 120 }),
	description: str({ minLength: 1, maxLength: 1000 }),
	domains: arr(str({ minLength: 1, maxLength: 64 })),
	systemPrompt: str({ minLength: 1, maxLength: 32000 }),
	tools: TOOL_LOADOUT_SCHEMA,
	model: opt(str({ minLength: 1, maxLength: 200 })),
	tier: opt(MODEL_TIER_SCHEMA),
	thinkingLevel: opt(THINKING_LEVEL_SCHEMA),
	skills: opt(arr(str({ minLength: 1 }))),
	maxTurns: opt(int({ minimum: 1, maximum: 100 })),
	permissionGate: opt(PERMISSION_GATE_SCHEMA),
	qualityGate: opt(QUALITY_GATE_SCHEMA),
	inputFirewall: opt(INPUT_FIREWALL_SCHEMA),
	tokenBudget: opt(TOKEN_BUDGET_SCHEMA),
	contextPolicy: opt(CONTEXT_POLICY_SCHEMA),
});

const definitionValidator = compile(SUB_HARNESS_DEFINITION_SCHEMA);

/** Resolve a ToolLoadoutSpec into the concrete list of tool names/patterns it requests. */
export function resolveToolLoadout(loadout: ToolLoadoutSpec): string[] {
	if (loadout.kind === "allowlist") {
		return [...new Set(loadout.tools)];
	}
	switch (loadout.preset) {
		case "coding":
			return [...BUILTIN_CODING_TOOLS];
		case "readonly":
			return [...BUILTIN_READONLY_TOOLS];
		case "browser":
			return [...BUILTIN_BROWSER_TOOLS];
		case "none":
			return [];
	}
}

/** Format a ToolLoadoutSpec into a concise human-readable label. */
export function formatToolLoadout(loadout: ToolLoadoutSpec): string {
	switch (loadout.kind) {
		case "preset":
			return loadout.preset === "none" ? "none" : `${loadout.preset} (${resolveToolLoadout(loadout).join(", ")})`;
		case "allowlist":
			return loadout.tools.length === 0 ? "none" : loadout.tools.join(", ");
	}
}

/**
 * Apply safe best-practice defaults (permission gate, token budget, maxTurns, compaction & truncation)
 * to a SubHarnessDefinition when omitted so no dynamically created harness runs unguarded.
 */
export function applyBestPracticeDefaults(def: SubHarnessDefinition): SubHarnessDefinition {
	const tools = resolveToolLoadout(def.tools);
	const hasMutating = tools.some((t) => t === "write" || t === "edit" || t === "bash" || t === "powershell");
	const readsExternalOrFiles = tools.length > 0;

	return {
		...def,
		tier: def.tier ?? (hasMutating ? "deep" : "fast"),
		maxTurns: def.maxTurns ?? (hasMutating ? 25 : 15),
		permissionGate: def.permissionGate ?? (hasMutating ? { kind: "block_destructive" } : { kind: "readonly_only" }),
		qualityGate:
			def.qualityGate ??
			(hasMutating
				? {
						blockUnsolicitedMarkdown: true,
						blockZeroDelayTimers: true,
						blockLegacyPythonIdioms: true,
						maxNestingDepth: 6,
					}
				: undefined),
		inputFirewall:
			def.inputFirewall ??
			(readsExternalOrFiles ? ({ enabled: true, mode: "flag" } satisfies InputFirewallSpec) : undefined),
		tokenBudget: def.tokenBudget ?? { maxTotalTokens: hasMutating ? 200_000 : 120_000 },
		contextPolicy: {
			compaction: {
				enabled: true,
				reserveTokens: hasMutating ? 16_384 : 8_192,
				keepRecentTokens: hasMutating ? 20_000 : 12_000,
				...def.contextPolicy?.compaction,
			},
			cacheWarming: def.contextPolicy?.cacheWarming ?? (hasMutating ? "streaming" : "off"),
			maxToolResultChars: def.contextPolicy?.maxToolResultChars ?? (hasMutating ? 12_000 : 10_000),
		},
	};
}

/** Format a PermissionGateSpec into a short label for diagnostics and prompts. */
export function formatPermissionGate(gate: PermissionGateSpec | undefined): string {
	if (!gate) return "allow_all";
	return gate.kind;
}

export interface ValidateDefinitionOptions {
	/** Optional capability ceiling: if set, requested tools must be a subset of these names. */
	allowedTools?: ReadonlySet<string>;
}

/** Validate untrusted input (disk JSON or LLM tool arguments) into a SubHarnessDefinition. */
export function validateSubHarnessDefinition(
	input: unknown,
	options?: ValidateDefinitionOptions,
): ValidationResult<SubHarnessDefinition> {
	const schemaErrors = definitionValidator.errors(input);
	if (schemaErrors.length > 0) {
		return {
			kind: "error",
			errors: schemaErrors.map((err) => `${err.path || "/"}: ${err.message}`),
		};
	}

	const def = input as SubHarnessDefinition;
	const errors: string[] = [];

	if (def.id === "agy") errors.push("id: agy is reserved for the external Antigravity CLI.");
	if (!HARNESS_ID_PATTERN.test(def.id)) {
		errors.push(`id: must match ${HARNESS_ID_PATTERN.source} (lowercase letters, digits, hyphens)`);
	}

	if (options?.allowedTools) {
		const requested = resolveToolLoadout(def.tools);
		const disallowed = requested.filter((tool) => !options.allowedTools?.has(tool));
		if (disallowed.length > 0) {
			errors.push(`tools: disallowed by capability ceiling: ${disallowed.join(", ")}`);
		}
	}

	if (errors.length > 0) {
		return { kind: "error", errors };
	}

	return {
		kind: "ok",
		value: {
			id: def.id,
			name: def.name,
			description: def.description,
			domains: [...def.domains],
			systemPrompt: def.systemPrompt,
			tools:
				def.tools.kind === "preset"
					? { kind: "preset", preset: def.tools.preset }
					: { kind: "allowlist", tools: [...def.tools.tools] },
			...(def.model !== undefined ? { model: def.model } : {}),
			...(def.tier !== undefined ? { tier: def.tier } : {}),
			...(def.thinkingLevel !== undefined ? { thinkingLevel: def.thinkingLevel } : {}),
			...(def.skills !== undefined ? { skills: [...def.skills] } : {}),
			...(def.maxTurns !== undefined ? { maxTurns: def.maxTurns } : {}),
			...(def.permissionGate !== undefined ? { permissionGate: def.permissionGate } : {}),
			...(def.qualityGate !== undefined ? { qualityGate: def.qualityGate } : {}),
			...(def.inputFirewall !== undefined
				? {
						inputFirewall: {
							enabled: def.inputFirewall.enabled,
							...(def.inputFirewall.mode !== undefined ? { mode: def.inputFirewall.mode } : {}),
							...(def.inputFirewall.extraPatterns !== undefined
								? { extraPatterns: [...def.inputFirewall.extraPatterns] }
								: {}),
						},
					}
				: {}),
			...(def.tokenBudget !== undefined ? { tokenBudget: { ...def.tokenBudget } } : {}),
			...(def.contextPolicy !== undefined
				? {
						contextPolicy: {
							...(def.contextPolicy.compaction ? { compaction: { ...def.contextPolicy.compaction } } : {}),
							...(def.contextPolicy.cacheWarming !== undefined
								? { cacheWarming: def.contextPolicy.cacheWarming }
								: {}),
							...(def.contextPolicy.maxToolResultChars !== undefined
								? { maxToolResultChars: def.contextPolicy.maxToolResultChars }
								: {}),
						},
					}
				: {}),
		},
	};
}
