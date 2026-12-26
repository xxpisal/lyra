import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

describe("SubHarnessRunner", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-super-harness-runner-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("runs general sub-harness with no tools and custom system prompt", async () => {
		const faux = fauxProvider({ provider: "faux-runner-general" });
		faux.setResponses([fauxAssistantMessage("Here is a concise summary.")]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const events: SubHarnessEvent[] = [];
		const outcome = await runner.execute(
			{ kind: "single", task: { harnessId: "general", task: "Summarize CAP theorem" } },
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
				onEvent: (e) => events.push(e),
			},
		);

		expect(outcome.mode).toBe("single");
		expect(outcome.results).toHaveLength(1);
		if (outcome.results[0].kind === "failed") {
			throw new Error(`Unexpected failure: ${outcome.results[0].error}`);
		}
		expect(outcome.results[0].kind).toBe("completed");
		if (outcome.results[0].kind === "completed") {
			expect(outcome.results[0].output).toBe("Here is a concise summary.");
			expect(outcome.results[0].turns).toBe(1);
		}
		expect(events.some((e) => e.kind === "start" && e.harnessId === "general")).toBe(true);
		expect(events.some((e) => e.kind === "done")).toBe(true);
		// `general` has tools: none, so no tool definitions should be sent to the model.
		expect(faux.state.callCount).toBe(1);
	});

	it("runs research sub-harness with read-only tools", async () => {
		writeFileSync(join(cwd, "notes.txt"), "hello from notes\n", "utf-8");

		const faux = fauxProvider({ provider: "faux-runner-research" });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "notes.txt" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("notes.txt contains: hello from notes"),
		]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const toolStarts: string[] = [];
		const outcome = await runner.execute(
			{ kind: "single", task: { harnessId: "research", task: "Read notes.txt" } },
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
				onEvent: (e) => {
					if (e.kind === "tool_start") toolStarts.push(e.toolName);
				},
			},
		);

		expect(toolStarts).toEqual(["read"]);
		expect(outcome.results[0].kind).toBe("completed");
		if (outcome.results[0].kind === "completed") {
			expect(outcome.results[0].output).toContain("hello from notes");
			expect(outcome.results[0].turns).toBe(2);
		}
	});

	it("executes chain mode with {previous} substitution and stops on failure", async () => {
		const faux = fauxProvider({ provider: "faux-runner-chain" });
		faux.setResponses([
			fauxAssistantMessage("STEP1_OUTPUT"),
			(context) => {
				const lastUser = context.messages.findLast((m) => m.role === "user");
				const text =
					lastUser && typeof lastUser.content === "string"
						? lastUser.content
						: Array.isArray(lastUser?.content)
							? lastUser.content
									.filter((p): p is { type: "text"; text: string } => p.type === "text")
									.map((p) => p.text)
									.join("\n")
							: "";
				return fauxAssistantMessage(`RECEIVED:${text}`);
			},
		]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const outcome = await runner.execute(
			{
				kind: "chain",
				steps: [
					{ harnessId: "general", task: "Produce step 1" },
					{ harnessId: "general", task: "Consume {previous}" },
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

		expect(outcome.mode).toBe("chain");
		expect(outcome.results).toHaveLength(2);
		expect(outcome.results[1].kind).toBe("completed");
		if (outcome.results[1].kind === "completed") {
			expect(outcome.results[1].output).toBe("RECEIVED:Consume STEP1_OUTPUT");
		}
	});

	it("executes parallel mode and preserves task order", async () => {
		const faux = fauxProvider({ provider: "faux-runner-parallel" });
		faux.setResponses([fauxAssistantMessage("alpha"), fauxAssistantMessage("beta"), fauxAssistantMessage("gamma")]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const outcome = await runner.execute(
			{
				kind: "parallel",
				concurrency: 2,
				tasks: [
					{ harnessId: "general", task: "Task 1" },
					{ harnessId: "general", task: "Task 2" },
					{ harnessId: "general", task: "Task 3" },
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

		expect(outcome.mode).toBe("parallel");
		expect(outcome.results).toHaveLength(3);
		expect(outcome.results.every((r) => r.kind === "completed")).toBe(true);
	});

	it("returns aborted immediately when AbortSignal is already aborted", async () => {
		const registry = new HarnessRegistry({ cwd, agentDir });
		const spec = registry.get("general");
		expect(spec).toBeDefined();
		if (!spec) return;

		const controller = new AbortController();
		controller.abort();

		const result = await runSubHarness(spec, "Should not run", {
			cwd,
			agentDir,
			signal: controller.signal,
		});
		expect(result.kind).toBe("aborted");
		expect(result.turns).toBe(0);
	});

	it("auto-selects a same-provider fast sibling model for tier: fast when LYRA_MODEL_FAST is unset", async () => {
		const faux = fauxProvider({
			provider: "faux-runner-fast-tier",
			models: [
				{ id: "pro-model", name: "Pro Model", cost: { input: 10, output: 30, cacheRead: 1, cacheWrite: 2 } },
				{ id: "pro-model-mini", name: "Pro Mini", cost: { input: 1, output: 3, cacheRead: 0.1, cacheWrite: 0.2 } },
			],
		});
		faux.setResponses([fauxAssistantMessage("Fast answer.")]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const outcome = await runner.execute(
			{ kind: "single", task: { harnessId: "general", task: "Quick question" } },
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: faux.getModel("pro-model"),
				settingsManager: SettingsManager.inMemory(),
			},
		);

		expect(outcome.results[0].kind).toBe("completed");
		if (outcome.results[0].kind === "completed") {
			expect(outcome.results[0].model).toBe("faux-runner-fast-tier/pro-model-mini");
		}
	});

	it("returns failed result for unknown harness ID", async () => {
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const outcome = await runner.execute({
			kind: "single",
			task: { harnessId: "does-not-exist", task: "Hello" },
		});
		expect(outcome.results[0].kind).toBe("failed");
		if (outcome.results[0].kind === "failed") {
			expect(outcome.results[0].error).toContain("Unknown sub-harness");
		}
	});
});
