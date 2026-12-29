import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { AGY_SUB_HARNESS, BUILTIN_SUB_HARNESSES } from "./presets.ts";
import {
	applyBestPracticeDefaults,
	formatPermissionGate,
	formatToolLoadout,
	HARNESS_ID_PATTERN,
	validateSubHarnessDefinition,
} from "./schema.ts";
import type { HarnessPersistScope, SubHarnessDefinition, SubHarnessSpec, ValidationResult } from "./types.ts";

export interface HarnessRegistryDiagnostic {
	path: string;
	message: string;
}

export interface HarnessRegistryOptions {
	/** Working directory for project-local `.pi/harnesses/`. Default: `process.cwd()`. */
	cwd?: string;
	/** Global Pi agent directory for `~/.pi/agent/harnesses/`. Default: `getAgentDir()`. */
	agentDir?: string;
	/** Whether project-local harnesses in `.pi/harnesses/` are trusted and loaded. Default: `false`. */
	projectTrusted?: boolean;
	/** Built-in harnesses to seed. Default: `BUILTIN_SUB_HARNESSES`. */
	builtins?: readonly SubHarnessSpec[];
	/** Optional capability ceiling applied to user, project, and runtime harnesses. */
	allowedTools?: ReadonlySet<string>;
}

/**
 * Registry of specialized sub-harnesses.
 * Precedence (lowest to highest): builtin < user < project < ephemeral (runtime-created).
 */
export class HarnessRegistry {
	private readonly cwd: string;
	private readonly agentDir: string;
	private projectTrusted: boolean;
	private readonly builtins: readonly SubHarnessSpec[];
	private readonly allowedTools?: ReadonlySet<string>;

	private readonly specs = new Map<string, SubHarnessSpec>();
	private catalog?: string;
	private readonly diagnostics: HarnessRegistryDiagnostic[] = [];

	constructor(options: HarnessRegistryOptions = {}) {
		this.cwd = resolve(options.cwd ?? process.cwd());
		this.agentDir = resolve(options.agentDir ?? getAgentDir());
		this.projectTrusted = options.projectTrusted ?? false;
		this.builtins = options.builtins ?? BUILTIN_SUB_HARNESSES;
		this.allowedTools = options.allowedTools;
		this.reload();
	}

	/** Directory for global user harnesses (`<agentDir>/harnesses`). */
	getUserHarnessesDir(): string {
		return join(this.agentDir, "harnesses");
	}

	/** Directory for project-local harnesses (`<cwd>/.pi/harnesses`). */
	getProjectHarnessesDir(): string {
		return join(this.cwd, ".pi", "harnesses");
	}

	/** Update project trust and reload disk definitions. */
	setProjectTrusted(trusted: boolean): void {
		if (this.projectTrusted === trusted) return;
		this.projectTrusted = trusted;
		this.reload();
	}

	/** Reload built-in, user, and (if trusted) project harnesses while preserving ephemeral ones. */
	reload(): void {
		const ephemerals = [...this.specs.values()].filter((spec) => spec.source.kind === "ephemeral");
		this.catalog = undefined;
		this.specs.clear();
		this.diagnostics.length = 0;

		for (const builtin of this.builtins) {
			if (builtin.id === "agy") {
				if (builtin !== AGY_SUB_HARNESS) throw new Error("Reserved external harness ID: agy");
				// An external CLI cannot enforce a native capability ceiling.
				if (this.allowedTools) continue;
			}
			this.specs.set(builtin.id, builtin);
		}

		this.loadFromDirectory(this.getUserHarnessesDir(), "user");
		if (this.projectTrusted) {
			this.loadFromDirectory(this.getProjectHarnessesDir(), "project");
		}

		for (const ephemeral of ephemerals) {
			this.specs.set(ephemeral.id, ephemeral);
		}
	}

	/** Return all registered sub-harnesses sorted by ID. */
	list(): SubHarnessSpec[] {
		return [...this.specs.values()].sort((a, b) => a.id.localeCompare(b.id));
	}

	/** Look up a sub-harness by ID. */
	get(id: string): SubHarnessSpec | undefined {
		return this.specs.get(id);
	}

	/** Whether a sub-harness ID is currently registered. */
	has(id: string): boolean {
		return this.specs.has(id);
	}

	/** Diagnostics collected while loading harness files from disk. */
	getDiagnostics(): readonly HarnessRegistryDiagnostic[] {
		return this.diagnostics;
	}

	/** Validate and register a new (or updated) runtime ephemeral sub-harness with best-practice defaults. */
	registerEphemeral(input: unknown, createdBy = "super-harness"): ValidationResult<SubHarnessSpec> {
		const validated = validateSubHarnessDefinition(input, { allowedTools: this.allowedTools });
		if (validated.kind === "error") {
			return validated;
		}
		const spec: SubHarnessSpec = {
			...applyBestPracticeDefaults(validated.value),
			source: {
				kind: "ephemeral",
				createdBy,
				createdAt: new Date().toISOString(),
			},
		};
		this.catalog = undefined;
		this.specs.set(spec.id, spec);
		return { kind: "ok", value: spec };
	}

	/** Persist a validated sub-harness definition to disk (`user` or `project` scope) and register it. */
	persist(input: unknown, scope: HarnessPersistScope): ValidationResult<SubHarnessSpec> {
		const validated = validateSubHarnessDefinition(input, { allowedTools: this.allowedTools });
		if (validated.kind === "error") {
			return validated;
		}
		const definition = applyBestPracticeDefaults(validated.value);
		const targetDir = scope === "user" ? this.getUserHarnessesDir() : this.getProjectHarnessesDir();
		const targetPath = this.resolveHarnessFilePath(targetDir, definition.id);

		mkdirSync(targetDir, { recursive: true });
		const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tempPath, `${JSON.stringify(definition, null, 2)}\n`, "utf-8");
		renameSync(tempPath, targetPath);

		const spec: SubHarnessSpec = {
			...definition,
			source: scope === "user" ? { kind: "user", path: targetPath } : { kind: "project", path: targetPath },
		};
		this.catalog = undefined;
		this.specs.set(spec.id, spec);
		return { kind: "ok", value: spec };
	}

	/** Promote an existing ephemeral sub-harness to persistent `user` or `project` storage. */
	promote(
		id: string,
		scope: HarnessPersistScope,
	): { kind: "promoted"; spec: SubHarnessSpec } | { kind: "error"; message: string } {
		const existing = this.specs.get(id);
		if (!existing) {
			return { kind: "error", message: `Unknown harness: "${id}"` };
		}
		if (existing.source.kind === "builtin") {
			return { kind: "error", message: `Built-in harness "${id}" is already permanently available.` };
		}
		const { source: _source, ...definition } = existing;
		const persisted = this.persist(definition, scope);
		if (persisted.kind === "error") {
			return { kind: "error", message: persisted.errors.join("; ") };
		}
		return { kind: "promoted", spec: persisted.value };
	}

	/**
	 * Remove a non-builtin sub-harness by ID.
	 * Deletes the backing file if the harness came from user or project disk storage.
	 */
	remove(id: string): { kind: "removed"; spec: SubHarnessSpec } | { kind: "error"; message: string } {
		const existing = this.specs.get(id);
		if (!existing) {
			return { kind: "error", message: `Unknown harness: "${id}"` };
		}
		if (existing.source.kind === "builtin") {
			return { kind: "error", message: `Cannot delete built-in harness "${id}"` };
		}
		if (existing.source.kind === "user" || existing.source.kind === "project") {
			if (existsSync(existing.source.path)) {
				unlinkSync(existing.source.path);
			}
		}
		this.specs.delete(id);
		// Restore any lower-precedence builtin/user definition shadowed by the deleted harness.
		this.reload();
		return { kind: "removed", spec: existing };
	}

	/** Format a compact catalog of registered sub-harnesses for the Super Harness system prompt. */
	formatCatalogForPrompt(): string {
		this.catalog ??= formatCatalogForPrompt(this.list());
		return this.catalog;
	}

	private loadFromDirectory(dir: string, scope: HarnessPersistScope): void {
		if (!existsSync(dir)) return;

		let entries: string[];
		try {
			entries = readdirSync(dir)
				.filter((name) => name.endsWith(".json"))
				.sort();
		} catch (error) {
			this.diagnostics.push({
				path: dir,
				message: `Failed to read harness directory: ${error instanceof Error ? error.message : String(error)}`,
			});
			return;
		}

		for (const filename of entries) {
			const filePath = join(dir, filename);
			let parsed: unknown;
			try {
				parsed = JSON.parse(readFileSync(filePath, "utf-8"));
			} catch (error) {
				this.diagnostics.push({
					path: filePath,
					message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
				});
				continue;
			}

			const validated = validateSubHarnessDefinition(parsed, { allowedTools: this.allowedTools });
			if (validated.kind === "error") {
				this.diagnostics.push({
					path: filePath,
					message: `Invalid harness definition: ${validated.errors.join("; ")}`,
				});
				continue;
			}

			const def: SubHarnessDefinition = validated.value;
			this.specs.set(def.id, {
				...def,
				source: scope === "user" ? { kind: "user", path: filePath } : { kind: "project", path: filePath },
			});
		}
	}

	private resolveHarnessFilePath(dir: string, id: string): string {
		if (!HARNESS_ID_PATTERN.test(id)) {
			throw new Error(`Invalid harness id: "${id}"`);
		}
		const resolvedDir = resolve(dir);
		const candidate = resolve(resolvedDir, `${id}.json`);
		const rel = relative(resolvedDir, candidate);
		if (rel.startsWith("..") || rel.includes("/") || rel.includes("\\")) {
			throw new Error(`Unsafe harness path for id "${id}"`);
		}
		return candidate;
	}
}

/** Format sub-harnesses in the supplied order for the router prompt. */
export function formatCatalogForPrompt(specs: readonly SubHarnessSpec[]): string {
	const lines: string[] = [];
	for (const spec of specs) {
		// Only abbreviate the actual presets. A user or session definition can shadow a native ID.
		if (spec === AGY_SUB_HARNESS) {
			lines.push(
				"- `agy` Antigravity CLI: external coder (commands/edits), ask_first (user approval); not read-only.",
			);
			continue;
		}
		if (BUILTIN_SUB_HARNESSES.includes(spec) && spec.tier && spec.tokenBudget?.maxTotalTokens !== undefined) {
			const tools = spec.tools.kind === "preset" ? spec.tools.preset : spec.tools.tools.join(",");
			const gate = formatPermissionGate(spec.permissionGate);
			const domains = spec.domains.filter((domain) => domain !== spec.id);
			lines.push(
				`- \`${spec.id}\` ${domains.join(",")} [${spec.tier}|${tools}|${gate}|${spec.tokenBudget.maxTotalTokens / 1000}k]`,
			);
			continue;
		}
		const domains = spec.domains.length > 0 ? ` | domains: ${spec.domains.join(", ")}` : "";
		const tier = spec.tier ? ` | tier: ${spec.tier}` : "";
		const gate = spec.permissionGate ? ` | gate: ${formatPermissionGate(spec.permissionGate)}` : "";
		const budget =
			spec.tokenBudget?.maxTotalTokens !== undefined ? ` | budget: ${spec.tokenBudget.maxTotalTokens} tok` : "";
		const model = spec.model ? ` | model: ${spec.model}` : "";
		lines.push(
			`- \`${spec.id}\` (${spec.name}, ${spec.source.kind}) — ${spec.description} [tools: ${formatToolLoadout(spec.tools)}${tier}${gate}${budget}${domains}${model}]`,
		);
	}
	return lines.join("\n");
}
