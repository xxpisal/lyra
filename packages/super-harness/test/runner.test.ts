import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { unfinishedWorkDisclosure } from "../src/behavior-spec.ts";
import { ProviderHealthTracker } from "../src/failover.ts";
import { GENERAL_SUB_HARNESS, RESEARCH_SUB_HARNESS } from "../src/presets.ts";
import { HarnessRegistry } from "../src/registry.ts";
import {
	adaptThinkingLevel,
	addUsage,
	createEmptyUsage,
	formatContextProfile,
	runSubHarness,
	SubHarnessRunner,
	SubHarnessSessionPool,
} from "../src/runner.ts";
import type { SubHarnessEvent } from "../src/types.ts";

async function createTestModelRuntime(
	faux: ReturnType<typeof fauxProvider>,
	agentDir: string,
	promptTokens?: number[],
): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	registerTestProvider(runtime, faux, promptTokens);
	return runtime;
}

function registerTestProvider(
	runtime: ModelRuntime,
	faux: ReturnType<typeof fauxProvider>,
	promptTokens?: number[],
): void {
	const defaultModel = faux.getModel();
	runtime.registerProvider(defaultModel.provider, {
		baseUrl: defaultModel.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		streamSimple: (model, context, options) => {
			const stream = faux.provider.streamSimple(model, context, options);
			if (promptTokens) {
				void stream.result().then(({ usage }) => {
					promptTokens.push(usage.input + usage.cacheRead + usage.cacheWrite);
				});
			}
			return stream;
		},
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
}

function toolTexts(messages: AgentMessage[]): string[] {
	return messages
		.filter((message) => message.role === "toolResult")
		.map((message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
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

	it("sums context totals and keeps independent peaks across profiled and unprofiled runs", () => {
		const usage = createEmptyUsage();
		expect(formatContextProfile(usage)).toBe("");
		addUsage(usage, {
			...createEmptyUsage(),
			peakPromptTokens: 120,
			toolTextChars: 80,
			peakToolTextChars: 40,
			readCalls: 3,
			repeatedReads: 1,
		});
		addUsage(usage, {
			...createEmptyUsage(),
			peakPromptTokens: 90,
			toolTextChars: 150,
			peakToolTextChars: 60,
			readCalls: 4,
			repeatedReads: 2,
		});
		addUsage(usage, createEmptyUsage());
		expect(usage).toMatchObject({
			peakPromptTokens: 120,
			toolTextChars: 230,
			peakToolTextChars: 60,
			readCalls: 7,
			repeatedReads: 3,
		});
		expect(formatContextProfile(usage)).toBe(
			"peak prompt tokens=120, reads=7, repeats=3, tool text chars=230, peak tool text chars=60",
		);
	});

	it("profiles delivered tool text without changing read evidence or retaining private data", async () => {
		const path = "private-notes.txt";
		const first = "private first line";
		const second = "private second line";
		writeFileSync(join(cwd, path), `${first}\n${second}`);
		const range = { path, offset: 1, limit: 1 };
		const ranges = [range, { ...range, offset: 2 }, range, { ...range, limit: 2 }, { ...range, offset: 9 }];
		const faux = fauxProvider({ provider: "faux-runner-profile" });
		const delivered: string[] = [];
		const prompts: number[] = [];
		faux.setResponses([
			fauxAssistantMessage(
				ranges.map((args) => fauxToolCall("read", args)),
				{ stopReason: "toolUse" },
			),
			(context) => {
				delivered.push(...toolTexts(context.messages));
				return fauxAssistantMessage("Evidence preserved.");
			},
		]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir, prompts);
		const events: SubHarnessEvent[] = [];
		const result = await runSubHarness({ ...RESEARCH_SUB_HARNESS, tier: undefined }, "private task", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel: faux.getModel(),
			onEvent: (event) => events.push(event),
		});

		expect(result).toMatchObject({ kind: "completed", output: "Evidence preserved.", turns: 2 });
		expect(events.filter((e) => e.kind === "tool_start").map((e) => e.args)).toEqual(ranges);
		const ends = events.filter((e) => e.kind === "tool_end");
		expect(ends).toHaveLength(ranges.length);
		expect(ends.filter((e) => e.isError)).toHaveLength(1);
		expect(delivered).toEqual([
			expect.stringContaining(first),
			second,
			delivered[0],
			`${first}\n${second}`,
			expect.stringContaining("beyond end of file"),
		]);
		const { usage } = result;
		expect(prompts[0]).toBeGreaterThan(0);
		expect(usage).toMatchObject({
			peakPromptTokens: usage.input + usage.cacheRead + usage.cacheWrite - prompts[0],
			toolTextChars: delivered.reduce((sum, text) => sum + text.length, 0),
			peakToolTextChars: Math.max(...delivered.map((text) => text.length)),
			readCalls: 4,
			repeatedReads: 1,
		});
		expect(Object.values(usage).every(Number.isFinite)).toBe(true);
		expect(formatContextProfile(usage)).not.toContain("private");
	});

	it("shortens identical reads only in model context, not history or usage", async ({ onTestFinished }) => {
		const path = "notes.txt";
		const original = "evidence".repeat(500);
		const changed = "revision".repeat(500);
		const marker = "[Same displayed text as the previous successful read of this path and range.]";
		writeFileSync(join(cwd, path), original);
		const faux = fauxProvider({ provider: "faux-runner-read-context" });
		const read = () => fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" });
		const prompts: string[][] = [];
		faux.setResponses([
			read(),
			(context) => {
				prompts.push(toolTexts(context.messages));
				return read();
			},
			(context) => {
				prompts.push(toolTexts(context.messages));
				writeFileSync(join(cwd, path), changed);
				return read();
			},
			(context) => {
				prompts.push(toolTexts(context.messages));
				return fauxAssistantMessage("Done.");
			},
		]);
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const defaultModel = faux.getModel();
		const events: SubHarnessEvent[] = [];
		const result = await runSubHarness({ ...RESEARCH_SUB_HARNESS, tier: undefined }, "Read notes", {
			cwd,
			agentDir,
			modelRuntime: await createTestModelRuntime(faux, agentDir),
			defaultModel,
			sessionPool,
			sessionKey: "notes",
			onEvent: (event) => events.push(event),
		});

		expect(result).toMatchObject({
			kind: "completed",
			turns: 4,
			usage: { readCalls: 3, repeatedReads: 2, toolTextChars: 12000, peakToolTextChars: 4000 },
		});
		const ends = events.filter((event) => event.kind === "tool_end");
		expect(ends).toHaveLength(3);
		for (const end of ends) expect(end).toMatchObject({ toolName: "read", isError: false });
		expect(prompts).toEqual([[original], [original, marker], [original, marker, changed]]);
		const session = sessionPool.get(
			RESEARCH_SUB_HARNESS.id,
			"notes",
			`${defaultModel.provider}/${defaultModel.id}`,
			cwd,
		);
		expect.assert(session);
		const raw = toolTexts(session.messages);
		expect(raw).toEqual([original, original, changed]);
		const chars = (texts: string[]) => texts.reduce((sum, text) => sum + text.length, 0);
		expect(chars(raw) - chars(prompts[2])).toBe(3923);
	});

	it("keeps prompt and read totals without replaying a tool-using task", async () => {
		const text = "evidence".repeat(500);
		writeFileSync(join(cwd, "notes.txt"), text);
		const primary = fauxProvider({ provider: "faux-profile-primary" });
		const fallback = fauxProvider({ provider: "faux-profile-fallback" });
		const read = () => fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" });
		primary.setResponses([
			read(),
			read(),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 429" }),
		]);
		fallback.setResponses([read(), fauxAssistantMessage("Recovered.")]);
		const prompts: number[] = [];
		const modelRuntime = await createTestModelRuntime(primary, agentDir, prompts);
		registerTestProvider(modelRuntime, fallback, prompts);
		const result = await runSubHarness({ ...RESEARCH_SUB_HARNESS, tier: undefined }, "Read notes", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel: primary.getModel(),
			fallbackPolicy: {
				enabled: true,
				allowPaid: true,
				allowCrossProvider: true,
				models: ["faux-profile-fallback/faux-1"],
			},
		});
		expect(prompts).toHaveLength(3);
		expect(fallback.state.callCount).toBe(0);
		expect(result.usage.peakPromptTokens).toBe(Math.max(...prompts));
		expect(result).toMatchObject({
			kind: "failed",
			usage: { readCalls: 2, repeatedReads: 1, toolTextChars: 2 * text.length, peakToolTextChars: text.length },
		});
	});

	it("honors standalone native retries and provider settings when fallback is off", async () => {
		const faux = fauxProvider({ provider: "faux-native" });
		const retries: (number | undefined)[] = [];
		faux.setResponses([
			(_, opts) => {
				retries.push(opts?.maxRetries);
				return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" });
			},
			fauxAssistantMessage("Recovered"),
		]);
		const result = await runSubHarness({ ...GENERAL_SUB_HARNESS, tier: undefined }, "Summarize", {
			cwd,
			agentDir,
			modelRuntime: await createTestModelRuntime(faux, agentDir),
			defaultModel: faux.getModel(),
			settingsManager: SettingsManager.inMemory({
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 4 } },
			}),
		});
		expect(retries).toEqual([4]);
		expect(result).toMatchObject({ kind: "completed", output: "Recovered" });
	});

	it.each([{ maxTotalTokens: 25000 }, { maxCostUsd: 0.025 }])(
		"reserves shared replacement capacity across parallel children: %o",
		async (budget) => {
			const primary = fauxProvider({ provider: "faux-parallel-primary" });
			const fallback = fauxProvider({
				provider: "faux-parallel-fallback",
				models: [{ id: "backup", cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }],
			});
			const fail = fauxAssistantMessage([], { stopReason: "error", errorMessage: "503" });
			primary.setResponses([fail, fail]);
			fallback.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			const modelRuntime = await createTestModelRuntime(primary, agentDir);
			registerTestProvider(modelRuntime, fallback);
			const runner = new SubHarnessRunner(new HarnessRegistry({ cwd, agentDir }));
			const options = {
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: primary.getModel(),
				routing: {
					policy: {
						enabled: true,
						allowPaid: true,
						allowCrossProvider: true,
						models: ["faux-parallel-fallback/backup"],
					},
					health: new ProviderHealthTracker(),
					remaining: () => budget,
					notify: () => {},
				},
			};
			const task = { harnessId: "general", task: "Summarize" };
			const outcome = await runner.execute({ kind: "parallel", tasks: [task, task] }, options);
			expect(fallback.state.callCount).toBe(1);
			expect(outcome.results.filter((result) => result.kind === "completed")).toHaveLength(1);
			await runner.execute({ kind: "single", task }, options);
			expect(fallback.state.callCount).toBe(2);
		},
	);

	it("counts the failed provider's tokens against the live fallback budget", async () => {
		const primary = fauxProvider({ provider: "faux-primary" });
		const fallback = fauxProvider({ provider: "faux-fallback" });
		// The failed response is billed, but there is not enough room left for the fallback.
		const text = "x".repeat(4000);
		primary.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "HTTP 429" })]);
		fallback.setResponses([fauxAssistantMessage(text)]);
		const modelRuntime = await createTestModelRuntime(primary, agentDir);
		registerTestProvider(modelRuntime, fallback);
		const maxTotalTokens = 100;
		const result = await runSubHarness(
			{ ...GENERAL_SUB_HARNESS, tier: undefined, tokenBudget: { maxTotalTokens } },
			"Summarize",
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: primary.getModel(),
				fallbackPolicy: {
					enabled: true,
					allowPaid: true,
					allowCrossProvider: true,
					models: ["faux-fallback/faux-1"],
				},
			},
		);

		expect(fallback.state.callCount).toBe(0);
		expect(result.usage.output).toBe(0);
		expect(result.usage.peakPromptTokens).toBeGreaterThan(0);
		expect(result).toMatchObject({
			kind: "failed",
			turns: 1,
			error:
				`Sub-harness "general": Token budget exceeded (${result.usage.totalTokens} > ${maxTotalTokens} tokens); ` +
				`cumulative usage: input=${result.usage.input}, output=0, cache reads=${result.usage.cacheRead}, ` +
				`cache writes=${result.usage.cacheWrite}, cost=$${result.usage.cost}; current attempt turns=1; ` +
				`${formatContextProfile(result.usage)}. ${unfinishedWorkDisclosure()}`,
		});
	});

	it("does not mistake a local 429-token limit for a provider rate limit", async () => {
		const faux = fauxProvider({ provider: "faux-local-budget" });
		faux.setResponses([fauxAssistantMessage("x".repeat(2000))]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const providerHealth = new ProviderHealthTracker();
		const defaultModel = faux.getModel();
		const result = await runSubHarness(
			{ ...GENERAL_SUB_HARNESS, tier: undefined, tokenBudget: { maxTotalTokens: 429 } },
			"Summarize",
			{ cwd, agentDir, modelRuntime, defaultModel, providerHealth },
		);

		expect(result).toMatchObject({ kind: "failed", error: expect.stringContaining("Token budget exceeded") });
		expect(providerHealth.isAvailable(defaultModel.provider)).toBe(true);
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

	it("raises inherited reasoning one step only for high-cost work", () => {
		expect(adaptThinkingLevel("Format the label", "low")).toEqual({ level: "low", task: "Format the label" });
		const raised = adaptThinkingLevel("Add a schema migration", "medium");
		expect(raised.level).toBe("high");
		expect(raised.task).toContain("medium -> high");
		expect(adaptThinkingLevel("Rotate a credential", "xhigh").level).toBe("xhigh");
		expect(adaptThinkingLevel("Thinking: low\nChange the API", "high").level).toBe("low");
	});

	it("does not raise a specialist with an explicit thinking level", async () => {
		const faux = fauxProvider({ provider: "faux-runner-thinking" });
		let prompt = "";
		faux.setResponses([
			(context) => {
				prompt = context.messages
					.filter((message) => message.role === "user")
					.map((message) =>
						typeof message.content === "string"
							? message.content
							: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
					)
					.join("\n");
				return fauxAssistantMessage("Done.");
			},
		]);
		await runSubHarness({ ...GENERAL_SUB_HARNESS, thinkingLevel: "low" }, "Change the API", {
			cwd,
			agentDir,
			modelRuntime: await createTestModelRuntime(faux, agentDir),
			defaultModel: faux.getModel(),
			defaultThinkingLevel: "medium",
		});
		expect(prompt).toBe("Change the API");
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

	it("does not auto-select a same-provider fast sibling model for tier: fast when LYRA_MODEL_FAST is unset", async () => {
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
			expect(outcome.results[0].model).toBe("faux-runner-fast-tier/pro-model");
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
