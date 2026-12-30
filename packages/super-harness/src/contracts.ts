// Lightweight domain contracts: shared glossary, two-gate tool guardrails (pre/post), and provenance.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { arr, compile, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { appendAuditEntry } from "./audit.ts";
import { PROVENANCE_SCHEMA } from "./decisions.ts";
import { redactSecrets } from "./secrets.ts";
import type { Provenance } from "./types.ts";

export const CONTRACTS_RELATIVE_PATH = join(".pi", "contracts.json");

const MAX_PATTERN_LENGTH = 200;
const MAX_TERMS = 64;
const MAX_RULES = 64;
const MUTATING_TOOLS = new Set(["write", "edit", "bash", "invoke_harness", "run_swarm"]);

export interface DomainTerm {
	term: string;
	definition: string;
	synonyms?: string[];
	notEquivalentTo?: string[];
}

export interface DomainRuleMatch {
	pathPattern?: string;
	textPattern?: string;
	requirePattern?: string;
}

export interface DomainRule {
	id: string;
	gate: "pre_tool" | "post_tool";
	tools: string[];
	action: "deny" | "warn" | "require_confirm";
	match: DomainRuleMatch;
	reason: string;
}

export interface DomainContractFile {
	version: 1;
	domain?: string;
	glossary?: DomainTerm[];
	rules: DomainRule[];
	provenance?: Provenance;
}

export type LoadContractResult =
	| { kind: "absent"; path: string }
	| { kind: "ok"; path: string; contract: DomainContractFile }
	| { kind: "invalid"; path: string; errors: string[] };

export type PreToolVerdict =
	| { kind: "allow"; warnings: Array<{ ruleId: string; reason: string }> }
	| { kind: "require_confirm"; ruleId: string; reason: string }
	| { kind: "deny"; ruleId: string; reason: string };

export type PostToolVerdict =
	| { kind: "allow"; warnings: Array<{ ruleId: string; reason: string }> }
	| { kind: "deny"; ruleId: string; reason: string };

const TERM_SCHEMA = obj({
	term: str({ minLength: 1, maxLength: 80 }),
	definition: str({ minLength: 1, maxLength: 400 }),
	synonyms: opt(arr(str({ minLength: 1, maxLength: 80 }), { maxItems: 16 })),
	notEquivalentTo: opt(arr(str({ minLength: 1, maxLength: 80 }), { maxItems: 16 })),
});

const RULE_MATCH_SCHEMA = obj({
	pathPattern: opt(str({ minLength: 1, maxLength: MAX_PATTERN_LENGTH })),
	textPattern: opt(str({ minLength: 1, maxLength: MAX_PATTERN_LENGTH })),
	requirePattern: opt(str({ minLength: 1, maxLength: MAX_PATTERN_LENGTH })),
});

const RULE_SCHEMA = obj({
	id: str({ minLength: 1, maxLength: 64 }),
	gate: union([lit("pre_tool"), lit("post_tool")]),
	tools: arr(str({ minLength: 1, maxLength: 64 }), { maxItems: 32 }),
	action: union([lit("deny"), lit("warn"), lit("require_confirm")]),
	match: RULE_MATCH_SCHEMA,
	reason: str({ minLength: 1, maxLength: 400 }),
});

const CONTRACT_SCHEMA = obj({
	version: lit(1),
	domain: opt(str({ minLength: 1, maxLength: 120 })),
	glossary: opt(arr(TERM_SCHEMA, { maxItems: MAX_TERMS })),
	rules: arr(RULE_SCHEMA, { maxItems: MAX_RULES }),
	provenance: opt(PROVENANCE_SCHEMA),
});

const contractValidator = compile(CONTRACT_SCHEMA);

/** Compile a bounded regex safely, rejecting nested quantifiers that risk ReDoS. */
export function compileSafeRegex(pattern: string): RegExp | undefined {
	if (!pattern || pattern.length > MAX_PATTERN_LENGTH) return undefined;
	// Reject nested quantifiers such as (a+)+, (a*)*, (a+){2,}
	if (/\([^)]*[+*?][^)]*\)\s*[+*{]/.test(pattern)) return undefined;
	try {
		return new RegExp(pattern, "i");
	} catch {
		return undefined;
	}
}

/** Load and validate `<cwd>/.pi/contracts.json`. Invalid files fail closed rather than silently disabling rules. */
export function loadContract(cwd: string): LoadContractResult {
	const path = join(cwd, CONTRACTS_RELATIVE_PATH);
	if (!existsSync(path)) return { kind: "absent", path };

	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf-8"));
	} catch (error) {
		return {
			kind: "invalid",
			path,
			errors: [
				`Invalid JSON in ${CONTRACTS_RELATIVE_PATH}: ${error instanceof Error ? error.message : String(error)}`,
			],
		};
	}

	const schemaErrors = contractValidator.errors(parsed);
	if (schemaErrors.length > 0) {
		return {
			kind: "invalid",
			path,
			errors: schemaErrors.map((e) => `${e.path || "/"}: ${e.message}`),
		};
	}

	const contract = parsed as DomainContractFile;
	const semanticErrors = validateContractSemantics(contract);
	if (semanticErrors.length > 0) {
		return { kind: "invalid", path, errors: semanticErrors };
	}

	return { kind: "ok", path, contract };
}

function validateContractSemantics(contract: DomainContractFile): string[] {
	const errors: string[] = [];
	const seenIds = new Set<string>();
	for (const rule of contract.rules) {
		if (seenIds.has(rule.id)) errors.push(`Duplicate rule id "${rule.id}".`);
		seenIds.add(rule.id);
		if (rule.gate === "post_tool" && rule.action === "require_confirm") {
			errors.push(`Rule "${rule.id}": post_tool rules cannot use action "require_confirm" (use "deny" or "warn").`);
		}
		const { pathPattern, textPattern, requirePattern } = rule.match;
		if (!pathPattern && !textPattern && !requirePattern) {
			errors.push(
				`Rule "${rule.id}": match must specify at least one of pathPattern, textPattern, or requirePattern.`,
			);
		}
		for (const [field, pattern] of [
			["pathPattern", pathPattern],
			["textPattern", textPattern],
			["requirePattern", requirePattern],
		] as const) {
			if (pattern !== undefined && !compileSafeRegex(pattern)) {
				errors.push(`Rule "${rule.id}": unsafe or invalid regex in ${field}.`);
			}
		}
	}
	return errors;
}

function matchesTool(rule: DomainRule, toolName: string): boolean {
	return rule.tools.length === 0 || rule.tools.includes("*") || rule.tools.includes(toolName);
}

function extractPathFromInput(input: unknown): string {
	if (!input || typeof input !== "object") return "";
	const record = input as Record<string, unknown>;
	for (const key of ["path", "filePath", "file_path", "cwd", "target"]) {
		if (typeof record[key] === "string") return record[key];
	}
	return "";
}

function serializeInputText(input: unknown): string {
	if (typeof input === "string") return input;
	try {
		return JSON.stringify(input ?? {});
	} catch {
		return "";
	}
}

function ruleTriggered(rule: DomainRule, pathText: string, bodyText: string): boolean {
	const { pathPattern, textPattern, requirePattern } = rule.match;
	if (pathPattern) {
		const re = compileSafeRegex(pathPattern);
		if (!re || !re.test(pathText)) return false;
	}
	if (textPattern) {
		const re = compileSafeRegex(textPattern);
		if (!re || !re.test(bodyText)) return false;
	}
	if (requirePattern) {
		const re = compileSafeRegex(requirePattern);
		// Trigger when the required pattern is MISSING.
		if (!re || re.test(bodyText)) return false;
	}
	return true;
}

/** Gate 1: evaluate proposed tool arguments against pre_tool domain rules before execution. */
export function evaluatePreTool(contract: DomainContractFile, toolName: string, input: unknown): PreToolVerdict {
	const pathText = extractPathFromInput(input);
	const bodyText = serializeInputText(input);
	const warnings: Array<{ ruleId: string; reason: string }> = [];
	let confirmHit: { ruleId: string; reason: string } | undefined;

	for (const rule of contract.rules) {
		if (rule.gate !== "pre_tool" || !matchesTool(rule, toolName)) continue;
		if (!ruleTriggered(rule, pathText, bodyText)) continue;
		if (rule.action === "deny") {
			return { kind: "deny", ruleId: rule.id, reason: rule.reason };
		}
		if (rule.action === "require_confirm" && !confirmHit) {
			confirmHit = { ruleId: rule.id, reason: rule.reason };
		} else if (rule.action === "warn") {
			warnings.push({ ruleId: rule.id, reason: rule.reason });
		}
	}

	if (confirmHit) return { kind: "require_confirm", ...confirmHit };
	return { kind: "allow", warnings };
}

/** Gate 2: evaluate tool output text against post_tool domain rules before returning to the LLM. */
export function evaluatePostTool(contract: DomainContractFile, toolName: string, outputText: string): PostToolVerdict {
	const warnings: Array<{ ruleId: string; reason: string }> = [];

	for (const rule of contract.rules) {
		if (rule.gate !== "post_tool" || !matchesTool(rule, toolName)) continue;
		if (!ruleTriggered(rule, "", outputText)) continue;
		if (rule.action === "deny") {
			return { kind: "deny", ruleId: rule.id, reason: rule.reason };
		}
		if (rule.action === "warn") {
			warnings.push({ ruleId: rule.id, reason: rule.reason });
		}
	}

	return { kind: "allow", warnings };
}

/** Format canonical domain glossary terms compactly for prompts or inspection. */
export function formatGlossaryForPrompt(contract: DomainContractFile, maxTerms = 12): string {
	const terms = contract.glossary?.slice(0, maxTerms) ?? [];
	if (terms.length === 0) return "";
	const header = contract.domain ? `Domain glossary (${contract.domain}):` : "Domain glossary:";
	const lines = terms.map((item) => {
		const parts = [`- **${item.term}**: ${item.definition}`];
		if (item.synonyms?.length) parts.push(`synonyms: ${item.synonyms.join(", ")}`);
		if (item.notEquivalentTo?.length) parts.push(`not equivalent to: ${item.notEquivalentTo.join(", ")}`);
		return parts.join(" | ");
	});
	return [header, ...lines].join("\n");
}

const CONTRACT_PRESETS = ["default", "auth-billing-strict", "monorepo-layers", "migration-guard"] as const;
export type ContractPreset = (typeof CONTRACT_PRESETS)[number];

/** Build a starter .pi/contracts.json for the chosen blast-radius preset. */
export function buildPresetContract(preset: ContractPreset = "default"): DomainContractFile {
	const baseProv: Provenance = {
		agent: "user",
		activity: `/guardrails init ${preset}`,
		recordedAt: new Date().toISOString(),
	};
	switch (preset) {
		case "auth-billing-strict":
			return {
				version: 1,
				domain: "auth-and-billing",
				glossary: [
					{
						term: "session-token",
						definition: "Short-lived credential bound to an authenticated user session.",
						notEquivalentTo: ["api-key", "refresh-token"],
					},
				],
				rules: [
					{
						id: "protect-env-files",
						gate: "pre_tool",
						tools: ["write", "edit"],
						action: "deny",
						match: { pathPattern: "(^|/)\\.env(\\.|$)" },
						reason: "Do not modify .env files directly.",
					},
					{
						id: "confirm-auth-billing-edits",
						gate: "pre_tool",
						tools: ["write", "edit"],
						action: "require_confirm",
						match: { pathPattern: "(^|/)(auth|billing|payment|stripe|oauth|jwt)" },
						reason: "High blast-radius auth/billing file requires explicit confirmation.",
					},
				],
				provenance: baseProv,
			};
		case "monorepo-layers":
			return {
				version: 1,
				domain: "monorepo-architecture",
				glossary: [
					{
						term: "domain-core",
						definition: "Pure business logic with zero UI or transport imports.",
						notEquivalentTo: ["ui-layer"],
					},
				],
				rules: [
					{
						id: "no-ui-in-core",
						gate: "pre_tool",
						tools: ["write", "edit"],
						action: "deny",
						match: { pathPattern: "(^|/)core/", textPattern: "from\\s+[^\\n]*(ui|react|components)" },
						reason: "Core modules must not import UI or React components.",
					},
				],
				provenance: baseProv,
			};
		case "migration-guard":
			return {
				version: 1,
				domain: "database-migrations",
				rules: [
					{
						id: "confirm-schema-migration",
						gate: "pre_tool",
						tools: ["write", "edit", "bash"],
						action: "require_confirm",
						match: { textPattern: "\\b(migrate|DROP\\s+TABLE|ALTER\\s+TABLE|TRUNCATE)\\b" },
						reason: "Destructive or schema-altering migration requires explicit confirmation.",
					},
				],
				provenance: baseProv,
			};
		default:
			return {
				version: 1,
				domain: "project-domain",
				glossary: [
					{
						term: "example-entity",
						definition: "Replace with your canonical domain concept and exact meaning.",
						synonyms: ["alias"],
						notEquivalentTo: ["unrelated-concept"],
					},
				],
				rules: [
					{
						id: "protect-env-files",
						gate: "pre_tool",
						tools: ["write", "edit"],
						action: "deny",
						match: { pathPattern: "(^|/)\\.env(\\.|$)" },
						reason: "Do not modify .env files directly; update .env.example or ask the user.",
					},
				],
				provenance: baseProv,
			};
	}
}

function writeContractAtomically(path: string, contract: DomainContractFile): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(contract, null, 2)}\n`, "utf-8");
	renameSync(tmp, path);
}

const GUARDRAILS_USAGE = [
	"/guardrails [status]               Show loaded .pi/contracts.json summary",
	"/guardrails glossary               Show canonical domain terms, synonyms, and distinctions",
	"/guardrails rules                  List Gate 1 (pre_tool) and Gate 2 (post_tool) rules",
	"/guardrails check                  Validate .pi/contracts.json schema and regex safety",
	"/guardrails init [preset]          Create .pi/contracts.json (default | auth-billing-strict | monorepo-layers | migration-guard)",
].join("\n");

/** Register two-gate domain guardrails (PreToolUse + PostToolUse) and the /guardrails command. */
export function registerDomainGuardrails(pi: ExtensionAPI): void {
	// Gate 1: validate proposed tool call arguments before execution.
	pi.on("tool_call", async (event, ctx) => {
		const loaded = loadContract(ctx.cwd);
		if (loaded.kind === "absent") return;
		if (loaded.kind === "invalid") {
			if (!MUTATING_TOOLS.has(event.toolName)) return;
			const reason = `Domain contract invalid (${CONTRACTS_RELATIVE_PATH}): ${loaded.errors[0]}. Fix or run /guardrails check before mutating.`;
			appendAuditEntry(ctx.cwd, {
				kind: "tool_blocked",
				harnessId: "lyra",
				toolName: event.toolName,
				detail: reason,
			});
			return { block: true, reason };
		}

		const verdict = evaluatePreTool(loaded.contract, event.toolName, event.input);
		if (verdict.kind === "allow") {
			for (const warning of verdict.warnings) {
				ctx.ui.notify(`Guardrail warning (${warning.ruleId}): ${warning.reason}`, "warning");
			}
			return;
		}
		if (verdict.kind === "deny") {
			const reason = `Domain contract (${verdict.ruleId}) blocked ${event.toolName}: ${verdict.reason}`;
			appendAuditEntry(ctx.cwd, {
				kind: "tool_blocked",
				harnessId: "lyra",
				toolName: event.toolName,
				detail: reason,
			});
			return { block: true, reason };
		}
		if (verdict.kind === "require_confirm") {
			const preview = redactSecrets(serializeInputText(event.input)).text.slice(0, 300);
			const approved =
				ctx.hasUI &&
				(await ctx.ui.confirm(
					`Guardrail confirmation (${verdict.ruleId})`,
					`${verdict.reason}\nTool: ${event.toolName}\nInput: ${preview}`,
				));
			if (!approved) {
				const reason = `Domain contract (${verdict.ruleId}) requires confirmation for ${event.toolName}: ${verdict.reason}`;
				appendAuditEntry(ctx.cwd, {
					kind: "tool_blocked",
					harnessId: "lyra",
					toolName: event.toolName,
					detail: reason,
				});
				return { block: true, reason };
			}
		}
	});

	// Gate 2: validate tool results against domain invariants before returning to the LLM.
	pi.on("tool_result", (event, ctx) => {
		const loaded = loadContract(ctx.cwd);
		if (loaded.kind !== "ok") return;
		const outputText = event.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		if (!outputText) return;

		const verdict = evaluatePostTool(loaded.contract, event.toolName, outputText);
		if (verdict.kind === "deny") {
			const notice = `[DOMAIN CONTRACT VIOLATION: ${verdict.ruleId}] Output from ${event.toolName} rejected: ${verdict.reason}`;
			appendAuditEntry(ctx.cwd, {
				kind: "tool_blocked",
				harnessId: "lyra",
				toolName: event.toolName,
				detail: notice,
			});
			return { content: [{ type: "text" as const, text: notice }] };
		}
		if (verdict.warnings.length > 0) {
			const notes = verdict.warnings.map((w) => `[DOMAIN CONTRACT WARNING: ${w.ruleId}] ${w.reason}`).join("\n");
			return { content: [...event.content, { type: "text" as const, text: notes }] };
		}
	});

	pi.registerCommand("guardrails", {
		description: "Inspect or initialize .pi/contracts.json domain glossary and 2-gate rules",
		async handler(args, ctx) {
			const [rawSub = "status", rawPreset] = args.trim().split(/\s+/);
			const sub = rawSub.toLowerCase();
			if (sub === "help") {
				ctx.ui.notify(`Lyra /guardrails usage:\n${GUARDRAILS_USAGE}`, "info");
				return;
			}
			if (sub === "init") {
				if (!ctx.hasUI) return ctx.ui.notify("Initializing contracts requires an interactive session.", "warning");
				const preset = (rawPreset?.toLowerCase() ?? "default") as ContractPreset;
				if (!CONTRACT_PRESETS.includes(preset)) {
					return ctx.ui.notify(`Unknown preset "${rawPreset}". Choose: ${CONTRACT_PRESETS.join(", ")}`, "warning");
				}
				const target = join(ctx.cwd, CONTRACTS_RELATIVE_PATH);
				if (existsSync(target)) {
					return ctx.ui.notify(
						`${CONTRACTS_RELATIVE_PATH} already exists. Run /guardrails check to validate.`,
						"info",
					);
				}
				const ok = await ctx.ui.confirm(
					"Create domain contracts?",
					`Create ${CONTRACTS_RELATIVE_PATH} using preset "${preset}"?`,
				);
				if (!ok) return;
				writeContractAtomically(target, buildPresetContract(preset));
				ctx.ui.notify(
					`Created ${CONTRACTS_RELATIVE_PATH} (preset: ${preset}). Edit it and run /guardrails check.`,
					"info",
				);
				return;
			}

			const loaded = loadContract(ctx.cwd);
			if (loaded.kind === "absent") {
				ctx.ui.notify(
					`No ${CONTRACTS_RELATIVE_PATH} found in this workspace. Run /guardrails init to create one.`,
					"info",
				);
				return;
			}
			if (loaded.kind === "invalid") {
				ctx.ui.notify(`Invalid ${CONTRACTS_RELATIVE_PATH}:\n- ${loaded.errors.join("\n- ")}`, "warning");
				return;
			}

			const { contract } = loaded;
			if (sub === "check") {
				ctx.ui.notify(
					`${CONTRACTS_RELATIVE_PATH} is valid (${contract.glossary?.length ?? 0} glossary terms, ${contract.rules.length} rules).`,
					"info",
				);
				return;
			}
			if (sub === "glossary") {
				const text = formatGlossaryForPrompt(contract, MAX_TERMS);
				ctx.ui.notify(text || "No glossary terms defined in .pi/contracts.json.", "info");
				return;
			}
			if (sub === "rules") {
				if (contract.rules.length === 0) {
					ctx.ui.notify("No rules defined in .pi/contracts.json.", "info");
					return;
				}
				const lines = contract.rules.map(
					(r) => `- [${r.gate}] ${r.id} (${r.action}) tools=[${r.tools.join(",") || "*"}]: ${r.reason}`,
				);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			if (sub === "status") {
				const preCount = contract.rules.filter((r) => r.gate === "pre_tool").length;
				const postCount = contract.rules.filter((r) => r.gate === "post_tool").length;
				const prov = contract.provenance
					? ` | provenance: ${contract.provenance.agent} via ${contract.provenance.activity}`
					: "";
				ctx.ui.notify(
					`Domain contract: ${contract.domain ?? "unnamed"} | glossary: ${contract.glossary?.length ?? 0} terms | Gate 1 (pre_tool): ${preCount} | Gate 2 (post_tool): ${postCount}${prov}`,
					"info",
				);
				return;
			}
			ctx.ui.notify(`Unknown /guardrails subcommand "${sub}".\n${GUARDRAILS_USAGE}`, "warning");
		},
	});
}

/** Optional helper for callers checking whether a contract file exists and has a glossary. */
export function loadGlossaryForPrompt(cwd: string): string {
	const loaded = loadContract(cwd);
	return loaded.kind === "ok" ? formatGlossaryForPrompt(loaded.contract) : "";
}

/** Convenience type re-export for extension wiring. */
export type GuardrailContext = ExtensionContext;
