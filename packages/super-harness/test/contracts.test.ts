import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CONTRACTS_RELATIVE_PATH,
	compileSafeRegex,
	type DomainContractFile,
	evaluatePostTool,
	evaluatePreTool,
	formatGlossaryForPrompt,
	loadContract,
	registerDomainGuardrails,
} from "../src/contracts.ts";
import { appendDecision, loadDecisions, recordProjectFact } from "../src/decisions.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "lyra-contracts-"));
	tempDirs.push(dir);
	return dir;
}

function writeContracts(cwd: string, content: unknown): void {
	const target = join(cwd, CONTRACTS_RELATIVE_PATH);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content, null, 2), "utf-8");
}

function createHarness(cwd: string, options: { hasUI?: boolean; confirmResult?: boolean } = {}) {
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void> | void>();
	const notify = vi.fn();
	const confirm = vi.fn(async () => options.confirmResult ?? true);

	const pi = {
		on(event: string, fn: (...args: unknown[]) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
			commands.set(name, def.handler);
		},
	} as unknown as ExtensionAPI;

	registerDomainGuardrails(pi);

	const ctx = {
		cwd,
		hasUI: options.hasUI ?? true,
		ui: { notify, confirm },
	} as unknown as ExtensionCommandContext;

	return {
		ctx: ctx as unknown as ExtensionContext,
		notify,
		confirm,
		async fireToolCall(toolName: string, input: unknown) {
			for (const fn of handlers.get("tool_call") ?? []) {
				const res = await fn({ toolName, input }, ctx);
				if (res) return res;
			}
			return undefined;
		},
		async fireToolResult(toolName: string, text: string) {
			for (const fn of handlers.get("tool_result") ?? []) {
				const res = await fn({ toolName, content: [{ type: "text", text }] }, ctx);
				if (res) return res;
			}
			return undefined;
		},
		async run(args = "") {
			const handler = commands.get("guardrails");
			if (!handler) throw new Error("/guardrails not registered");
			await handler(args, ctx);
		},
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("domain contracts schema and regex safety", () => {
	it("returns absent when .pi/contracts.json does not exist", () => {
		const cwd = makeTempDir();
		expect(loadContract(cwd).kind).toBe("absent");
	});

	it("rejects invalid JSON, duplicate IDs, post_tool require_confirm, and ReDoS patterns", () => {
		expect(compileSafeRegex("(a+)+$")).toBeUndefined();
		expect(compileSafeRegex("(^|/)\\.env$")).toBeInstanceOf(RegExp);

		const cwd = makeTempDir();
		writeContracts(cwd, "{not json");
		expect(loadContract(cwd).kind).toBe("invalid");

		writeContracts(cwd, {
			version: 1,
			rules: [
				{
					id: "dup",
					gate: "post_tool",
					tools: ["bash"],
					action: "require_confirm",
					match: { textPattern: "(a+)+" },
					reason: "bad rule",
				},
				{
					id: "dup",
					gate: "pre_tool",
					tools: ["write"],
					action: "deny",
					match: {},
					reason: "empty match",
				},
			],
		});
		const loaded = loadContract(cwd);
		expect(loaded.kind).toBe("invalid");
		if (loaded.kind === "invalid") {
			const joined = loaded.errors.join("\n");
			expect(joined).toContain("Duplicate rule id");
			expect(joined).toContain("post_tool rules cannot use action");
			expect(joined).toContain("unsafe or invalid regex");
			expect(joined).toContain("must specify at least one");
		}
	});
});

describe("two-gate domain guardrails (Gate 1 pre_tool + Gate 2 post_tool)", () => {
	const sampleContract: DomainContractFile = {
		version: 1,
		domain: "order-shop",
		glossary: [
			{
				term: "hot-dog",
				definition: "Frankfurter served in a split bun.",
				synonyms: ["frankfurter"],
				notEquivalentTo: ["sandwich"],
			},
		],
		rules: [
			{
				id: "no-env-write",
				gate: "pre_tool",
				tools: ["write", "edit"],
				action: "deny",
				match: { pathPattern: "(^|/)\\.env(\\.|$)" },
				reason: "Never edit .env directly.",
			},
			{
				id: "confirm-migration",
				gate: "pre_tool",
				tools: ["bash"],
				action: "require_confirm",
				match: { textPattern: "migrate" },
				reason: "Database migrations require explicit user confirmation.",
			},
			{
				id: "warn-todo",
				gate: "pre_tool",
				tools: ["write"],
				action: "warn",
				match: { textPattern: "TODO_TEMP" },
				reason: "Avoid leaving temporary markers.",
			},
			{
				id: "require-verified-exit",
				gate: "post_tool",
				tools: ["bash"],
				action: "deny",
				match: { requirePattern: "exit 0|PASS" },
				reason: "Verification command output must include pass evidence.",
			},
			{
				id: "flag-deprecated",
				gate: "post_tool",
				tools: ["read"],
				action: "warn",
				match: { textPattern: "DEPRECATED_API" },
				reason: "File uses deprecated API.",
			},
		],
	};

	it("evaluates pre_tool deny, require_confirm, and warn rules deterministically", () => {
		expect(evaluatePreTool(sampleContract, "write", { path: ".env.local", content: "X=1" })).toEqual({
			kind: "deny",
			ruleId: "no-env-write",
			reason: "Never edit .env directly.",
		});
		expect(evaluatePreTool(sampleContract, "bash", { command: "npm run migrate" })).toEqual({
			kind: "require_confirm",
			ruleId: "confirm-migration",
			reason: "Database migrations require explicit user confirmation.",
		});
		expect(evaluatePreTool(sampleContract, "write", { path: "src/a.ts", content: "TODO_TEMP" })).toEqual({
			kind: "allow",
			warnings: [{ ruleId: "warn-todo", reason: "Avoid leaving temporary markers." }],
		});
		expect(evaluatePreTool(sampleContract, "read", { path: ".env.local" })).toEqual({
			kind: "allow",
			warnings: [],
		});
	});

	it("evaluates post_tool deny (missing required pattern) and warn rules", () => {
		expect(evaluatePostTool(sampleContract, "bash", "1 test failed")).toEqual({
			kind: "deny",
			ruleId: "require-verified-exit",
			reason: "Verification command output must include pass evidence.",
		});
		expect(evaluatePostTool(sampleContract, "bash", "All tests PASS")).toEqual({
			kind: "allow",
			warnings: [],
		});
		expect(evaluatePostTool(sampleContract, "read", "calls DEPRECATED_API()")).toEqual({
			kind: "allow",
			warnings: [{ ruleId: "flag-deprecated", reason: "File uses deprecated API." }],
		});
	});

	it("enforces Gate 1 and Gate 2 hooks, fails closed on invalid contracts, and supports /guardrails", async () => {
		const cwd = makeTempDir();
		writeContracts(cwd, sampleContract);
		const h = createHarness(cwd, { confirmResult: false });

		// Gate 1 deny blocks write to .env
		const blocked = await h.fireToolCall("write", { path: ".env", content: "KEY=1" });
		expect(blocked).toMatchObject({ block: true });

		// Gate 1 require_confirm blocks when user declines
		const declined = await h.fireToolCall("bash", { command: "npm run migrate" });
		expect(declined).toMatchObject({ block: true });
		expect(h.confirm).toHaveBeenCalledOnce();

		// Gate 2 deny replaces violating output
		const rejected = (await h.fireToolResult("bash", "error: failed")) as { content: Array<{ text: string }> };
		expect(rejected.content[0].text).toContain("[DOMAIN CONTRACT VIOLATION: require-verified-exit]");

		// Gate 2 warn appends warning note
		const warned = (await h.fireToolResult("read", "uses DEPRECATED_API")) as { content: Array<{ text: string }> };
		expect(warned.content.at(-1)?.text).toContain("[DOMAIN CONTRACT WARNING: flag-deprecated]");

		// /guardrails subcommands
		await h.run("status");
		expect(h.notify.mock.calls.at(-1)?.[0]).toContain("order-shop");
		await h.run("glossary");
		expect(h.notify.mock.calls.at(-1)?.[0]).toContain("not equivalent to: sandwich");
		await h.run("rules");
		expect(h.notify.mock.calls.at(-1)?.[0]).toContain("[pre_tool] no-env-write");

		// Invalid contract fails closed on mutating tools, not read-only tools
		writeContracts(cwd, "{broken");
		expect(await h.fireToolCall("write", { path: "src/a.ts" })).toMatchObject({ block: true });
		expect(await h.fireToolCall("read", { path: "src/a.ts" })).toBeUndefined();
	});

	it("initializes a starter contract with provenance via /guardrails init", async () => {
		const cwd = makeTempDir();
		const h = createHarness(cwd, { confirmResult: true });
		await h.run("init");
		expect(existsSync(join(cwd, CONTRACTS_RELATIVE_PATH))).toBe(true);
		const loaded = loadContract(cwd);
		expect(loaded.kind).toBe("ok");
		if (loaded.kind === "ok") {
			expect(loaded.contract.provenance?.agent).toBe("user");
			expect(loaded.contract.provenance?.activity).toBe("/guardrails init default");
		}
	});

	it("formats glossary terms with synonyms and non-equivalence distinctions", () => {
		const text = formatGlossaryForPrompt(sampleContract);
		expect(text).toContain("Domain glossary (order-shop):");
		expect(text).toContain("**hot-dog**");
		expect(text).toContain("synonyms: frankfurter");
		expect(text).toContain("not equivalent to: sandwich");
	});
});

describe("PROV-O-inspired provenance on decisions and project facts", () => {
	it("persists and reloads provenance on decisions while remaining compatible with entries without provenance", () => {
		const cwd = makeTempDir();
		const saved = appendDecision(cwd, {
			title: "Use two-gate guardrails",
			decision: "Validate inputs pre-tool and invariants post-tool.",
			rationale: "Keep LLM as brain and client code as logic.",
			expectedPain: "medium",
			files: ["packages/super-harness/src/contracts.ts"],
			provenance: {
				agent: "lyra",
				activity: "record_decision",
				inputs: ["packages/super-harness/src/contracts.ts"],
				recordedAt: "2026-12-30T04:00:00.000Z",
			},
		});
		expect(saved.kind).toBe("ok");

		const loaded = loadDecisions(cwd);
		expect(loaded.errors).toEqual([]);
		expect(loaded.decisions).toHaveLength(1);
		expect(loaded.decisions[0].provenance).toMatchObject({
			agent: "lyra",
			activity: "record_decision",
			inputs: ["packages/super-harness/src/contracts.ts"],
		});

		const raw = JSON.parse(readFileSync(loaded.path, "utf-8")) as { decisions: unknown[] };
		expect(raw.decisions).toHaveLength(1);

		const fact = recordProjectFact({
			title: "Lesson",
			fact: "Always verify exit codes in code.",
			evidence: "user confirmation",
			verified: true,
			provenance: {
				agent: "user",
				activity: "/memory lesson",
				recordedAt: "2026-12-30T04:00:00.000Z",
			},
		});
		expect(fact.provenance).toEqual({
			agent: "user",
			activity: "/memory lesson",
			recordedAt: "2026-12-30T04:00:00.000Z",
		});
	});
});
