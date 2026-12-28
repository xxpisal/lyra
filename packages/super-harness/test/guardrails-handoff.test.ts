import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatOutcomeText, formatUsageSummary } from "../src/extension.ts";
import { ASK_FIRST_DENIED_REASON, checkTokenBudget, evaluatePermissionGate, fitToolResult } from "../src/guardrails.ts";
import { extractHandoffNote, resolvePhaseTask } from "../src/handoff.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { formatContextProfile, runSubHarness, SubHarnessRunner } from "../src/runner.ts";
import type { InvokeHarnessOutcome, SubHarnessEvent } from "../src/types.ts";

async function createTestModelRuntime(faux: ReturnType<typeof fauxProvider>, agentDir: string): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const defaultModel = faux.getModel();
	runtime.registerProvider(defaultModel.provider, {
		baseUrl: defaultModel.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		streamSimple: (model, context, options) => faux.provider.streamSimple(model, context, options),
		models: faux.models.map((m) => ({
			id: m.id,
			name: m.name,
			reasoning: m.reasoning,
			input: m.input,
			cost: m.cost,
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
		})),
	});
	return runtime;
}

describe("resolvePhaseTask", () => {
	it("replaces repeated placeholders once without interpreting replacement syntax or nested placeholders", () => {
		const note = "$& $` $' $$ {previous_full} {handoff_notes}";
		const full = "raw $& {handoff_notes}";
		const history = "history $$ {previous}";
		expect(resolvePhaseTask("{previous}|{previous_full}|{handoff_notes}|{previous}", note, full, history)).toEqual({
			task: `${note}|${full}|${history}|${note}`,
			includesPreviousNote: true,
		});
	});

	it("prepends history only when available and no explicit placeholder was used", () => {
		expect(resolvePhaseTask("Plan", "", "", "")).toEqual({ task: "Plan", includesPreviousNote: false });
		expect(resolvePhaseTask("Fix {unknown}", "note", "raw", "history")).toEqual({
			task: "Prior phase handoff notes:\nhistory\n\nCurrent phase task:\nFix {unknown}",
			includesPreviousNote: true,
		});
		expect(resolvePhaseTask("Fix {previous}", "", "raw", "history").task).toBe("Fix ");
	});

	it.each([
		["{previous}", "note", true],
		["{handoff_notes}", "history", true],
		["{previous_full}", "raw note", false],
	] as const)("tracks note inclusion by placeholder, not text overlap: %s", (template, task, includesPreviousNote) => {
		expect(resolvePhaseTask(template, "note", "raw note", "history")).toEqual({ task, includesPreviousNote });
	});
});

describe("guardrails and phased handoffs", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-super-harness-guardrails-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("evaluates permission gates for destructive commands and protected paths", () => {
		expect(evaluatePermissionGate({ kind: "block_destructive" }, "bash", { command: "rm -rf /tmp/foo" })).toContain(
			"blocked command",
		);
		expect(evaluatePermissionGate({ kind: "block_destructive" }, "write", { path: ".env.local" })).toContain(
			"protected path",
		);
		expect(evaluatePermissionGate({ kind: "block_destructive" }, "write", { path: "src/app.ts" })).toBeUndefined();
		expect(evaluatePermissionGate({ kind: "readonly_only" }, "write", { path: "src/app.ts" })).toContain(
			"readonly_only",
		);
	});

	it("enforces block_destructive permission gate inside a live coding sub-harness session", async () => {
		const faux = fauxProvider({ provider: "faux-gate-live" });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: ".env", content: "SECRET=1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Blocked from writing .env.\n<handoff_note>- .env write blocked by gate</handoff_note>"),
		]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const coding = registry.get("coding");
		expect(coding).toBeDefined();
		if (!coding) return;

		const events: SubHarnessEvent[] = [];
		const result = await runSubHarness(coding, "Write .env", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel: faux.getModel(),
			settingsManager: SettingsManager.inMemory(),
			onEvent: (e) => events.push(e),
		});

		expect(existsSync(join(cwd, ".env"))).toBe(false);
		expect(events.some((e) => e.kind === "tool_blocked" && e.toolName === "write")).toBe(true);
		expect(result.kind).toBe("completed");
		if (result.kind === "completed") {
			expect(result.handoffNote).toBe("- .env write blocked by gate");
		}
	});

	it("extracts concise handoff notes and passes them across phased chain handoffs", async () => {
		expect(extractHandoffNote("Long transcript...\n<handoff_note>\n- Found bug in auth.ts:42\n</handoff_note>")).toBe(
			"- Found bug in auth.ts:42",
		);

		const faux = fauxProvider({ provider: "faux-phased-handoff" });
		let phase2Prompt = "";
		faux.setResponses([
			fauxAssistantMessage(
				"Detailed raw analysis of 50 files...\n<handoff_note>- Bug in src/auth.ts:42 (missing null check)</handoff_note>",
			),
			(context) => {
				const lastUser = context.messages.findLast((m) => m.role === "user");
				phase2Prompt = contentText(lastUser?.content ?? "");
				return fauxAssistantMessage("Fixed!\n<handoff_note>- Added null check in src/auth.ts:42</handoff_note>");
			},
		]);

		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const outcome = await runner.execute(
			{
				kind: "chain",
				steps: [
					{ harnessId: "general", phase: "scout", task: "Find the auth bug" },
					{ harnessId: "general", phase: "implement", task: "Fix the bug" },
				],
			},
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
			},
		);

		expect(outcome.results).toHaveLength(2);
		expect(outcome.results[0].phase).toBe("scout");
		expect(outcome.results[1].phase).toBe("implement");
		// Phase 2 automatically received the concise handoff note, not the raw 50-file transcript.
		expect(phase2Prompt).toContain("Phase 1: scout (general)");
		expect(phase2Prompt).toContain("Bug in src/auth.ts:42");
		expect(phase2Prompt).not.toContain("Detailed raw analysis of 50 files");
	});

	it.each([
		{ scenario: "unchanged", expected: "Source matches: notes.txt" },
		{ scenario: "changed", expected: "Recheck source: notes.txt" },
		{ scenario: "unmatched", expected: undefined },
		{ scenario: "cross-cwd", expected: undefined },
		{ scenario: "no-read", expected: undefined },
		{ scenario: "ask-reader", expected: undefined },
	])("limits source advisories to cited reads in the same workspace: $scenario", async ({ scenario, expected }) => {
		const source = join(cwd, "notes.txt");
		writeFileSync(source, "private original contents");
		const recipientCwd = scenario === "cross-cwd" ? join(tempRoot, "other") : cwd;
		if (recipientCwd !== cwd) mkdirSync(recipientCwd);
		const citation = scenario === "unmatched" ? "other.txt" : "notes.txt";
		const note = `Observed \`${citation}\` $& {previous_full}`;
		const faux = fauxProvider({ provider: `faux-source-${scenario}` });
		let readResult = "";
		let prompt = "";
		let recipientContext = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "notes.txt" })], { stopReason: "toolUse" }),
			(context) => {
				readResult = contentText(context.messages.findLast((m) => m.role === "toolResult")?.content ?? "");
				if (scenario === "changed") writeFileSync(source, "private updated contents");
				return fauxAssistantMessage(`${readResult}\n<handoff_note>${note}</handoff_note>`);
			},
			(context) => {
				prompt = contentText(context.messages.findLast((m) => m.role === "user")?.content ?? "");
				recipientContext = context.messages.map((m) => contentText(m.content)).join("\n");
				return fauxAssistantMessage("Done.");
			},
		]);
		const registry = new HarnessRegistry({ cwd, agentDir });
		let recipient = scenario === "no-read" ? "general" : "coding";
		if (scenario === "ask-reader") {
			recipient = scenario;
			const registered = registry.registerEphemeral({
				id: recipient,
				name: "Ask Reader",
				description: "Asks before reading files",
				domains: ["research"],
				systemPrompt: "Read files only when approved.",
				tools: { kind: "preset", preset: "readonly" },
				permissionGate: { kind: "ask_first", tools: ["read"] },
			});
			expect(registered.kind).toBe("ok");
		}
		const approvals: string[] = [];
		const runner = new SubHarnessRunner(registry);
		const outcome = await runner.execute(
			{
				kind: "chain",
				steps: [
					{ harnessId: "research", task: "Read notes.txt" },
					{ harnessId: recipient, cwd: recipientCwd, task: "Review {previous}" },
				],
			},
			{
				cwd,
				agentDir,
				modelRuntime: await createTestModelRuntime(faux, agentDir),
				defaultModel: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
				confirm: async (title) => {
					approvals.push(title);
					return true;
				},
			},
		);

		expect(approvals).toEqual([]);
		expect(outcome.results.map((result) => result.kind)).toEqual(["completed", "completed"]);
		expect(readResult).toContain("private original contents");
		expect(prompt).toContain(`Review ${note}`);
		expect(recipientContext).not.toContain("private original contents");
		expect(recipientContext).not.toContain("private updated contents");
		if (expected) expect(prompt).toContain(expected);
		else expect(prompt).not.toMatch(/earlier notes are unchecked|Handoff freshness|Source matches:|Recheck source:/);
	});

	it.each([
		{ task: "Review findings", history: true },
		{ task: "Review {handoff_notes}", history: true },
		{ task: "Review {previous_full}", history: false },
	])("scopes freshness to the latest phase: $task", async ({ task, history }) => {
		const source = join(cwd, "notes.txt");
		writeFileSync(source, "Release blocked");
		const faux = fauxProvider({ provider: "faux-phase-freshness" });
		const reads: string[] = [];
		let prompt = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "notes.txt" })], { stopReason: "toolUse" }),
			(context) => {
				reads.push(contentText(context.messages.findLast((m) => m.role === "toolResult")?.content ?? ""));
				writeFileSync(source, "Release approved");
				return fauxAssistantMessage("<handoff_note>`notes.txt` blocks release</handoff_note>");
			},
			fauxAssistantMessage([fauxToolCall("read", { path: "notes.txt" })], { stopReason: "toolUse" }),
			(context) => {
				reads.push(contentText(context.messages.findLast((m) => m.role === "toolResult")?.content ?? ""));
				return fauxAssistantMessage("Second report.\n<handoff_note>`notes.txt` approves release</handoff_note>");
			},
			(context) => {
				prompt = contentText(context.messages.findLast((m) => m.role === "user")?.content ?? "");
				return fauxAssistantMessage("Done.");
			},
		]);
		const runner = new SubHarnessRunner(new HarnessRegistry({ cwd, agentDir }));
		const outcome = await runner.execute(
			{
				kind: "chain",
				steps: [
					{ harnessId: "research", task: "Read notes.txt" },
					{ harnessId: "research", task: "Recheck notes.txt" },
					{ harnessId: "coding", task },
				],
			},
			{
				cwd,
				agentDir,
				modelRuntime: await createTestModelRuntime(faux, agentDir),
				defaultModel: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
			},
		);

		expect(outcome.results.map((result) => result.kind)).toEqual(["completed", "completed", "completed"]);
		expect(reads).toEqual(["Release blocked", "Release approved"]);
		expect(prompt).toContain("`notes.txt` approves release");
		if (history) {
			expect(prompt).toContain("`notes.txt` blocks release");
			expect(prompt).toContain("Phase 2 only; earlier notes are unchecked.");
			expect(prompt).toContain("Source matches: notes.txt");
			expect(prompt).not.toContain("Recheck source:");
		} else {
			expect(prompt).toContain("Second report.");
			expect(prompt).not.toContain("`notes.txt` blocks release");
			expect(prompt).not.toMatch(/earlier notes are unchecked|Handoff freshness|Source matches:|Recheck source:/);
		}
	});

	it("checks token and cost budgets", () => {
		const usage = { input: 500, output: 600, cacheRead: 0, cacheWrite: 0, cost: 0.12, totalTokens: 1100 };
		expect(checkTokenBudget(usage, { maxTotalTokens: 1000 })).toContain("Token budget exceeded");
		expect(checkTokenBudget(usage, { maxCostUsd: 0.1 })).toContain("Cost budget exceeded");
		expect(checkTokenBudget(usage, { maxTotalTokens: 2000, maxCostUsd: 0.5 })).toBeUndefined();
	});

	it("enforces interactive ask_first permission gate with refusal message on denial", async () => {
		const faux = fauxProvider({ provider: "faux-ask-first" });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "hello.txt", content: "hi" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Understood, I will not write hello.txt."),
		]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const registered = registry.registerEphemeral({
			id: "ask-coder",
			name: "Ask-First Coder",
			description: "Asks before mutating files",
			domains: ["coding"],
			systemPrompt: "Write files only when approved.",
			tools: { kind: "preset", preset: "coding" },
			permissionGate: { kind: "ask_first" },
		});
		expect(registered.kind).toBe("ok");
		if (registered.kind !== "ok") return;

		const prompts: string[] = [];
		const events: SubHarnessEvent[] = [];
		const result = await runSubHarness(registered.value, "Create hello.txt", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel: faux.getModel(),
			settingsManager: SettingsManager.inMemory(),
			confirm: async (title) => {
				prompts.push(title);
				return false;
			},
			onEvent: (e) => events.push(e),
		});

		expect(prompts).toEqual(["Allow ask-coder -> write?"]);
		expect(existsSync(join(cwd, "hello.txt"))).toBe(false);
		expect(events.some((e) => e.kind === "tool_blocked" && e.reason === ASK_FIRST_DENIED_REASON)).toBe(true);
		expect(result.kind).toBe("completed");
	});

	it("truncates oversized tool results at the source via maxToolResultChars", async () => {
		expect(fitToolResult("abcdefghij", 4)).toBe("abcd\n[cut: 6 more characters. Ask for a smaller part.]");

		writeFileSync(join(cwd, "big.txt"), "A".repeat(2000), "utf-8");
		const faux = fauxProvider({ provider: "faux-tool-trunc" });
		let seenToolResultText = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "big.txt" })], { stopReason: "toolUse" }),
			(context) => {
				const tr = context.messages.findLast((m) => m.role === "toolResult");
				if (tr && Array.isArray(tr.content)) {
					seenToolResultText = tr.content
						.filter((p): p is { type: "text"; text: string } => p.type === "text")
						.map((p) => p.text)
						.join("\n");
				}
				return fauxAssistantMessage("Read truncated file.");
			},
		]);

		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const registered = registry.registerEphemeral({
			id: "tight-reader",
			name: "Tight Reader",
			description: "Caps tool output at 300 chars",
			domains: ["research"],
			systemPrompt: "Read files.",
			tools: { kind: "preset", preset: "readonly" },
			contextPolicy: { maxToolResultChars: 300 },
		});
		expect(registered.kind).toBe("ok");
		if (registered.kind !== "ok") return;

		const result = await runSubHarness(registered.value, "Read big.txt", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel: faux.getModel(),
			settingsManager: SettingsManager.inMemory(),
		});

		expect(result.kind).toBe("completed");
		expect(seenToolResultText).toContain("[cut:");
		expect(seenToolResultText).toContain("Ask for a smaller part.");
	});

	it("retries phases that fail before output in a fresh context when maxRetries > 0", async () => {
		const faux = fauxProvider({ provider: "faux-phase-retry" });
		faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "transient failure" }),
			fauxAssistantMessage("Recovered on attempt 2\n<handoff_note>- Phase 1 recovered</handoff_note>"),
		]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const outcome = await runner.execute(
			{
				kind: "chain",
				steps: [{ harnessId: "general", phase: "flaky", task: "Do work", maxRetries: 1 }],
			},
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
			},
		);

		expect(outcome.results).toHaveLength(1);
		expect(outcome.results[0].kind).toBe("completed");
		expect(outcome.results[0].attempts).toBe(2);
		if (outcome.results[0].kind === "completed") {
			expect(outcome.results[0].handoffNote).toBe("- Phase 1 recovered");
		}
	});

	it.each(["chain", "parallel"] as const)("shows per-task usage only in expanded %s results", (mode) => {
		const outcome: InvokeHarnessOutcome = {
			mode,
			results: [
				{
					kind: "completed",
					harnessId: "research",
					phase: "scout",
					task: "Locate bug",
					turns: 1,
					output: "Full report",
					handoffNote: "Found bug",
					usage: { input: 100, output: 150, cacheRead: 800, cacheWrite: 100, cost: 0.0024, totalTokens: 1150 },
				},
				{
					kind: "failed",
					harnessId: "coding",
					task: "Fix bug",
					turns: 1,
					error: "timeout",
					partialOutput: "",
					handoffNote: "",
					usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 100, cost: 0.001, totalTokens: 650 },
				},
			],
			usage: { input: 600, output: 200, cacheRead: 800, cacheWrite: 200, cost: 0.0034, totalTokens: 1800 },
		};
		expect(formatUsageSummary(outcome)).toBe("total:1800 in:600 out:200 cacheRead:800 (50%) cacheWrite:200 $0.0034");
		const expanded = formatOutcomeText(outcome, "expanded");
		expect(expanded).toContain(
			"research:scout (completed) ===\ntotal:1150 in:100 out:150 cacheRead:800 (80%) cacheWrite:100 $0.0024",
		);
		expect(expanded).toContain(
			"coding (failed) ===\ntotal:650 in:500 out:50 cacheRead:0 cacheWrite:100 $0.0010\n[failed: timeout]",
		);
		expect(formatOutcomeText(outcome, "router")).not.toContain("total:");
		const first = outcome.results[0];
		expect(formatOutcomeText({ mode: "single", results: [first], usage: first.usage }, "expanded")).toBe(
			"Full report",
		);
	});

	it("shows the context profile above single output without changing router text or collapsed usage", () => {
		const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.001, totalTokens: 150 };
		const profiled = { ...usage, peakPromptTokens: 100, readCalls: 2, repeatedReads: 1 };
		const result = {
			kind: "completed" as const,
			harnessId: "research",
			task: "Locate bug",
			turns: 1,
			output: "Full report",
			handoffNote: "Found bug",
			usage: profiled,
		};
		const outcome: InvokeHarnessOutcome = { mode: "single", results: [result], usage: profiled };
		const profile = formatContextProfile(profiled);
		expect(profile).not.toBe("");
		expect(formatOutcomeText(outcome, "expanded")).toBe(`${profile}\nFull report`);
		expect(formatOutcomeText(outcome, "router")).toBe("Full report");
		expect(formatUsageSummary(outcome)).toBe("total:150 in:100 out:50 cacheRead:0 cacheWrite:0 $0.0010");
		expect(formatOutcomeText({ ...outcome, results: [{ ...result, usage }] }, "expanded")).toBe("Full report");
	});

	it.each(["chain", "parallel"] as const)("shows each %s profile once, including in budget errors", (mode) => {
		const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.001, totalTokens: 150 };
		const first = { ...usage, peakPromptTokens: 100, toolTextChars: 80, peakToolTextChars: 60 };
		const second = { ...usage, peakPromptTokens: 75 };
		const error = `Token budget exceeded. ${formatContextProfile(second)}`;
		const task = { harnessId: "coding", task: "Fix bug", turns: 1, partialOutput: "", handoffNote: "" };
		const outcome: InvokeHarnessOutcome = {
			mode,
			results: [
				{ ...task, kind: "failed", error: "timeout", usage: first },
				{ ...task, kind: "failed", error, usage: second },
			],
			usage: { ...usage, input: 200, output: 100, totalTokens: 300, cost: 0.002 },
		};
		const summary = formatUsageSummary(outcome.results[0]);
		const expanded = formatOutcomeText(outcome, "expanded");
		expect(expanded).toContain(`${summary}\n${formatContextProfile(first)}\n[failed: timeout]`);
		expect(expanded).toContain(`${summary}\n[failed: ${error}]`);
		expect(formatOutcomeText(outcome, "router")).toBe(
			`=== [1/2] coding (failed) ===\n[failed: timeout]\n\n=== [2/2] coding (failed) ===\n[failed: ${error}]`,
		);
	});

	it("routes sub-harnesses to different models based on modelTiers", async () => {
		const faux = fauxProvider({
			provider: "faux-tiers",
			models: [
				{ id: "fast-mini", name: "Fast Mini" },
				{ id: "deep-pro", name: "Deep Pro" },
			],
		});
		faux.setResponses([fauxAssistantMessage("Fast answer.")]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const general = registry.get("general");
		expect(general).toBeDefined();
		if (!general) return;

		const result = await runSubHarness(general, "Quick question", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel: faux.getModel("deep-pro"),
			modelTiers: { fast: "faux-tiers/fast-mini", deep: "faux-tiers/deep-pro" },
			settingsManager: SettingsManager.inMemory(),
		});

		expect(result.kind).toBe("completed");
		expect(result.model).toBe("faux-tiers/fast-mini");
	});
});
