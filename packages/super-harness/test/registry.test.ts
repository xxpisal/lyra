import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HarnessRegistry } from "../src/registry.ts";
import { resolveToolLoadout, validateSubHarnessDefinition } from "../src/schema.ts";

describe("validateSubHarnessDefinition", () => {
	it("accepts a valid sub-harness definition", () => {
		const res = validateSubHarnessDefinition({
			id: "sql-auditor",
			name: "SQL Auditor",
			description: "Audits SQL migrations for lock hazards",
			domains: ["postgres", "migrations"],
			systemPrompt: "Audit SQL migrations carefully.",
			tools: { kind: "preset", preset: "readonly" },
			thinkingLevel: "high",
			maxTurns: 12,
		});
		expect(res.kind).toBe("ok");
		if (res.kind === "ok") {
			expect(res.value.id).toBe("sql-auditor");
			expect(resolveToolLoadout(res.value.tools)).toEqual(["read", "grep", "find", "ls"]);
		}
	});

	it("rejects invalid slug IDs including path traversal", () => {
		const res = validateSubHarnessDefinition({
			id: "../evil",
			name: "Evil",
			description: "Bad id",
			domains: ["bad"],
			systemPrompt: "Nope",
			tools: { kind: "preset", preset: "none" },
		});
		expect(res.kind).toBe("error");
	});

	it("enforces allowedTools capability ceiling", () => {
		const res = validateSubHarnessDefinition(
			{
				id: "writer",
				name: "Writer",
				description: "Tries to request bash",
				domains: ["coding"],
				systemPrompt: "Edit files.",
				tools: { kind: "preset", preset: "coding" },
			},
			{ allowedTools: new Set(["read", "grep", "find", "ls"]) },
		);
		expect(res.kind).toBe("error");
		if (res.kind === "error") {
			expect(res.errors.join("\n")).toContain("disallowed by capability ceiling");
		}
	});
});

describe("HarnessRegistry", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-super-harness-test-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("seeds external and native specialists with separate permissions", () => {
		const registry = new HarnessRegistry({ cwd, agentDir });
		expect(registry.list().map((h) => h.id)).toEqual([
			"agy",
			"browser",
			"coding",
			"general",
			"research",
			"reviewer",
			"security",
			"statechart",
			"triage",
			"verify",
		]);
		expect(registry.get("browser")?.tools).toEqual({ kind: "preset", preset: "browser" });
		expect(registry.get("coding")?.tools).toEqual({ kind: "preset", preset: "coding" });
		expect(registry.get("general")?.tools).toEqual({ kind: "preset", preset: "none" });
		expect(registry.get("research")?.tools).toEqual({ kind: "preset", preset: "readonly" });
		expect(registry.get("reviewer")?.tools).toEqual({
			kind: "allowlist",
			tools: ["read", "grep", "find", "ls", "bash"],
		});
		expect(registry.get("security")?.tools).toEqual({ kind: "preset", preset: "readonly" });
		expect(registry.get("security")?.inputFirewall).toEqual({ enabled: true, mode: "redact" });
		expect(registry.get("statechart")?.tools).toEqual({ kind: "preset", preset: "readonly" });
		expect(registry.get("triage")?.tools).toEqual({ kind: "preset", preset: "none" });
		expect(registry.get("verify")?.tools).toEqual({
			kind: "allowlist",
			tools: ["read", "grep", "find", "ls", "bash"],
		});
	});

	it("reserves the external ID across disk, persistence, session restore and capability ceilings", () => {
		const registry = new HarnessRegistry({ cwd, agentDir, projectTrusted: true });
		const agy = registry.get("agy");
		expect(agy?.permissionGate?.kind).toBe("ask_first");
		const collision = {
			id: "agy",
			name: "Shadow",
			domains: [],
			description: "custom",
			systemPrompt: "task",
			tools: { kind: "preset", preset: "coding" },
		};
		for (const dir of [registry.getProjectHarnessesDir(), registry.getUserHarnessesDir()]) {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "shadow.json"), JSON.stringify(collision));
		}
		registry.reload();
		expect(registry.getDiagnostics()).toHaveLength(2);
		expect(registry.registerEphemeral(collision).kind).toBe("error");
		expect(registry.persist(collision, "user").kind).toBe("error");
		expect(registry.get("agy")).toBe(agy);
		expect(new HarnessRegistry({ cwd, agentDir, allowedTools: new Set(["read"]) }).has("agy")).toBe(false);
	});

	it("loads user harnesses and gates project harnesses behind projectTrusted", () => {
		mkdirSync(join(agentDir, "harnesses"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "harnesses"), { recursive: true });

		writeFileSync(
			join(agentDir, "harnesses", "docs.json"),
			JSON.stringify({
				id: "docs",
				name: "Docs Writer",
				description: "Writes documentation",
				domains: ["docs"],
				systemPrompt: "Write crisp docs.",
				tools: { kind: "preset", preset: "readonly" },
			}),
		);
		writeFileSync(
			join(cwd, ".pi", "harnesses", "project-only.json"),
			JSON.stringify({
				id: "project-only",
				name: "Project Harness",
				description: "Repo-specific harness",
				domains: ["repo"],
				systemPrompt: "Follow repo rules.",
				tools: { kind: "preset", preset: "none" },
			}),
		);

		const untrusted = new HarnessRegistry({ cwd, agentDir, projectTrusted: false });
		expect(untrusted.has("docs")).toBe(true);
		expect(untrusted.has("project-only")).toBe(false);

		untrusted.setProjectTrusted(true);
		expect(untrusted.has("project-only")).toBe(true);
		expect(untrusted.get("project-only")?.source.kind).toBe("project");
	});

	it("persists, removes, and protects built-in harnesses", () => {
		const registry = new HarnessRegistry({ cwd, agentDir, projectTrusted: true });

		const persisted = registry.persist(
			{
				id: "sql-auditor",
				name: "SQL Auditor",
				description: "Audits SQL",
				domains: ["sql"],
				systemPrompt: "Audit SQL.",
				tools: { kind: "preset", preset: "readonly" },
			},
			"user",
		);
		expect(persisted.kind).toBe("ok");
		const expectedPath = join(agentDir, "harnesses", "sql-auditor.json");
		expect(existsSync(expectedPath)).toBe(true);

		const builtinRemoval = registry.remove("coding");
		expect(builtinRemoval.kind).toBe("error");

		const removed = registry.remove("sql-auditor");
		expect(removed.kind).toBe("removed");
		expect(existsSync(expectedPath)).toBe(false);
		expect(registry.has("sql-auditor")).toBe(false);
	});

	it("records diagnostics instead of throwing on malformed harness files", () => {
		mkdirSync(join(agentDir, "harnesses"), { recursive: true });
		writeFileSync(join(agentDir, "harnesses", "broken.json"), "{ not valid json");

		const registry = new HarnessRegistry({ cwd, agentDir });
		expect(registry.getDiagnostics().length).toBe(1);
		expect(registry.has("coding")).toBe(true);
	});

	it("applies best-practice defaults on creation and promotes ephemeral harnesses to disk", () => {
		const registry = new HarnessRegistry({ cwd, agentDir });
		const created = registry.registerEphemeral({
			id: "sql-auditor",
			name: "SQL Auditor",
			description: "Audits SQL",
			domains: ["sql"],
			systemPrompt: "Audit SQL.",
			tools: { kind: "preset", preset: "readonly" },
		});
		expect(created.kind).toBe("ok");
		if (created.kind === "ok") {
			expect(created.value.tier).toBe("fast");
			expect(created.value.permissionGate).toEqual({ kind: "readonly_only" });
			expect(created.value.tokenBudget?.maxTotalTokens).toBe(120_000);
			expect(created.value.contextPolicy?.maxToolResultChars).toBe(10_000);
			expect(created.value.contextPolicy?.compaction?.enabled).toBe(true);
		}

		const promoted = registry.promote("sql-auditor", "user");
		expect(promoted.kind).toBe("promoted");
		if (promoted.kind === "promoted") {
			expect(promoted.spec.source.kind).toBe("user");
			if (promoted.spec.source.kind === "user") {
				expect(existsSync(promoted.spec.source.path)).toBe(true);
			}
		}
	});
});
