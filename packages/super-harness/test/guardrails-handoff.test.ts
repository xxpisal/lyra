import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatUsageSummary } from "../src/extension.ts";
import { ASK_FIRST_DENIED_REASON, checkTokenBudget, evaluatePermissionGate, fitToolResult } from "../src/guardrails.ts";
import { extractHandoffNote } from "../src/handoff.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { runSubHarness, SubHarnessRunner } from "../src/runner.ts";
import type { SubHarnessEvent } from "../src/types.ts";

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
				phase2Prompt =
					lastUser && typeof lastUser.content === "string"
						? lastUser.content
						: Array.isArray(lastUser?.content)
							? lastUser.content
									.filter((p): p is { type: "text"; text: string } => p.type === "text")
									.map((p) => p.text)
									.join("\n")
							: "";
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

	it("retries failed phases in a fresh context when maxRetries > 0", async () => {
		const faux = fauxProvider({ provider: "faux-phase-retry" });
		faux.setResponses([
			fauxAssistantMessage("boom", { stopReason: "error", errorMessage: "transient failure" }),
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

	it("formats cache-hit percentage and cost in usage summary", () => {
		const summary = formatUsageSummary({
			mode: "single",
			results: [],
			usage: { input: 200, output: 150, cacheRead: 800, cacheWrite: 0, cost: 0.0024, totalTokens: 1150 },
		});
		expect(summary).toBe("in:1000 cached:800 (80%) out:150 $0.0024");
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
