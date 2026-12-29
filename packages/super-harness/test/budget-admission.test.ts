import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { adjustMaxTokensForThinking } from "@earendil-works/pi-ai/api/simple-options";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ProviderHealthTracker } from "../src/failover.ts";
import { CODING_SUB_HARNESS, RESEARCH_SUB_HARNESS } from "../src/presets.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { type RunSubHarnessOptions, runSubHarness, SubHarnessRunner, SubHarnessSessionPool } from "../src/runner.ts";
import type { SubHarnessRunResult, TokenBudgetSpec } from "../src/types.ts";
import { fitProviderOutput, measureContextPressure, planRequest } from "../src/worker-budget.ts";
import { extractCheckEvidence } from "../src/worker-reports.ts";

async function setup(parent: TokenBudgetSpec = {}, beforeFirstResponse?: () => Promise<void>, api?: string) {
	const cwd = mkdtempSync(join(tmpdir(), "budget-admission-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "notes.txt"), "evidence");
	const modelRuntime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const faux = fauxProvider({
		provider: "budget-admission",
		api,
		models: [
			{ id: "main", maxTokens: 16_384, reasoning: !!api },
			{ id: "backup", maxTokens: api ? 32_768 : 16_384, reasoning: !!api },
		],
	});
	const defaultModel = faux.getModel();
	const responses = [fauxAssistantMessage("done")];
	const models: string[] = [];
	const remaining = () => parent;
	const requests: { texts: string[]; maxTokens?: number; reasoning?: string }[] = [];
	const fallbacks: string[] = [];
	modelRuntime.registerProvider(defaultModel.provider, {
		api: faux.api,
		baseUrl: defaultModel.baseUrl,
		apiKey: "fake",
		models: faux.models,
		streamSimple(model, context, options) {
			const texts = context.messages.flatMap((message) => {
				if (message.role !== "toolResult" && message.role !== "user") return [];
				if (typeof message.content === "string") return [message.content];
				return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
			});
			requests.push({ texts, maxTokens: options?.maxTokens, reasoning: options?.reasoning });
			const stream = createAssistantMessageEventStream();
			const message = { ...responses[models.length], provider: model.provider, model: model.id };
			models.push(model.id);
			message.usage = {
				...message.usage,
				input: 10,
				totalTokens: 10,
				cost: { ...message.usage.cost, input: 0.25, total: 0.25 },
			};
			const finish = () => {
				stream.push({ type: "start", partial: message });
				for (const [contentIndex, part] of message.content.entries()) {
					if (part.type === "text")
						stream.push({ type: "text_delta", contentIndex, delta: part.text, partial: message });
				}
				if (message.stopReason === "error") stream.push({ type: "error", reason: "error", error: message });
				else stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
			};
			if (beforeFirstResponse && models.length === 1) void beforeFirstResponse().then(finish);
			else finish();
			return stream;
		},
	});
	function options(): RunSubHarnessOptions {
		return {
			cwd,
			agentDir: cwd,
			modelRuntime,
			defaultModel,
			routing: {
				policy: { enabled: fallbacks.length > 0, allowPaid: true, allowCrossProvider: false, models: fallbacks },
				health: new ProviderHealthTracker(),
				remaining,
				notify: () => {},
			},
		};
	}
	return {
		models,
		fallbacks,
		responses,
		requests,
		cwd,
		options,
		defaultModel,
		run(tokenBudget: TokenBudgetSpec = {}, overrides: RunSubHarnessOptions = {}) {
			return runSubHarness({ ...RESEARCH_SUB_HARNESS, tier: undefined, tokenBudget }, "Inspect notes", {
				...options(),
				...overrides,
			});
		},
	};
}

describe("provider output ceilings", () => {
	const context = normalizeContext({ messages: [] });
	const base = fauxProvider({ models: [{ id: "anthropic.claude-3", reasoning: true }] }).getModel();
	const request = { reasoning: "high" as const, thinkingBudgets: { high: 4096 } };

	it.each(["anthropic-messages", "bedrock-converse-stream"])("allows the exact USD-limited %s ceiling", (api) => {
		const model = { ...base, api, cost: { ...base.cost, output: 1 } };
		const budget = { maxTotalTokens: Infinity, maxCostUsd: 0.00512 };
		const plan = planRequest(model, 100, model.maxTokens, budget, undefined);
		const fit = fitProviderOutput(model, context, request, plan.output);
		expect(fit.kind).toBe("ready");
		if (fit.kind !== "ready") return;
		expect(
			adjustMaxTokensForThinking(fit.maxTokens, model.maxTokens, request.reasoning, request.thinkingBudgets),
		).toEqual({
			maxTokens: 5120,
			thinkingBudget: 4096,
		});
		expect(fitProviderOutput(model, context, request, plan.output - 1).kind).toBe("blocked");
		expect(fitProviderOutput({ ...model, contextWindow: 9000 }, context, request, plan.output).kind).toBe("blocked");
	});

	it("does not subtract a token budget for adaptive effort or disabled thinking", () => {
		const model = { ...base, api: "anthropic-messages", compat: { forceAdaptiveThinking: true } };
		expect(fitProviderOutput(model, context, request, 100)).toEqual({ kind: "ready", maxTokens: 100 });
		expect(fitProviderOutput({ ...model, compat: {} }, context, {}, 100)).toEqual({ kind: "ready", maxTokens: 100 });
	});

	it("preserves an explicit thinking budget that already shares the answer ceiling", () => {
		const model = { ...base, api: "openai-completions", compat: { supportsThinkingTokenBudget: true } };
		expect(fitProviderOutput(model, context, request, 5119).kind).toBe("blocked");
		expect(fitProviderOutput(model, context, request, 5120)).toEqual({ kind: "ready", maxTokens: 5120 });
	});

	it("requires the full direct OpenAI allowance for ChatGPT sign-in or unresolved auth", () => {
		const direct = { ...base, api: "openai-responses", provider: "openai", baseUrl: "https://api.openai.com/v1" };
		for (const auth of [{}, { apiKey: "session-token" }]) {
			expect(fitProviderOutput(direct, context, auth, direct.maxTokens - 1).kind).toBe("blocked");
			expect(fitProviderOutput(direct, context, auth, direct.maxTokens).kind).toBe("ready");
		}
		const key = { apiKey: "sk-test" };
		expect(fitProviderOutput(direct, context, key, 100).kind).toBe("ready");
		const unsupported = { ...direct, compat: { supportsMaxOutputTokens: false } };
		expect(fitProviderOutput(unsupported, context, key, 100).kind).toBe("blocked");
		expect(fitProviderOutput(unsupported, context, key, unsupported.maxTokens).kind).toBe("ready");
		for (const override of [
			{ provider: "other" },
			{ baseUrl: "https://gateway.test" },
			{ api: "azure-openai-responses" },
		]) {
			expect(fitProviderOutput({ ...direct, ...override }, context, {}, 100).kind).toBe("ready");
		}
	});

	it("sends a clipped Responses limit only when the provider can enforce it", async () => {
		const fixture = await setup({}, undefined, "openai-responses");
		const model = fixture.defaultModel;
		const cost = { ...model.cost, output: 16_000 };
		const run = (tokens: number, supportsMaxOutputTokens: boolean) =>
			fixture.run(
				{ maxCostUsd: (tokens * cost.output) / 1e6 },
				{ defaultModel: { ...model, cost, compat: { supportsMaxOutputTokens } } },
			);
		for (const result of [await run(15, true), await run(16, false)]) {
			expect(result).toMatchObject({ kind: "failed", turns: 0, error: expect.stringContaining("cannot enforce") });
		}
		expect(fixture.requests).toHaveLength(0);
		expect(await run(16, true)).toMatchObject({ kind: "completed" });
		expect(fixture.requests).toMatchObject([{ maxTokens: 16 }]);
	});
});

describe("interrupted worker effects", () => {
	function timeout() {
		return fauxAssistantMessage(
			fauxToolCall("bash", { command: 'node -e "setTimeout(() => {}, 2000)"', timeout: 0.1 }),
			{ stopReason: "toolUse" },
		);
	}

	it("keeps the raw timeout across truncation and a final answer but not a later pooled task", async () => {
		const fixture = await setup();
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const options = { ...fixture.options(), sessionPool, sessionKey: "shell" };
		const spec = { ...CODING_SUB_HARNESS, tier: undefined, contextPolicy: { maxToolResultChars: 5 } };
		fixture.responses.unshift(timeout(), timeout());
		fixture.responses.push(
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo Command timed out; exit 1" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("reported failure"),
		);
		expect(await runSubHarness(spec, "Run command", options)).toMatchObject({
			kind: "completed",
			uncertainEffects: true,
		});
		expect(fixture.requests[1].texts.at(-1)).toContain("[cut:");
		expect(fixture.requests[2].texts.at(-1)).toContain("Do not retry");
		const next = await runSubHarness(spec, "Check ordinary exit", options);
		expect(next.kind).toBe("completed");
		expect(next.uncertainEffects).toBeUndefined();
	});

	it("retains effects and cumulative usage when a safe phase retry encounters an interruption", async () => {
		const fixture = await setup();
		const runner = new SubHarnessRunner(new HarnessRegistry({ cwd: fixture.cwd, agentDir: fixture.cwd }));
		fixture.responses.unshift(fauxAssistantMessage([], { stopReason: "error", errorMessage: "503" }), timeout());
		const outcome = await runner.execute(
			{ kind: "chain", steps: [{ harnessId: "coding", task: "Run command", maxRetries: 2 }] },
			{ ...fixture.options(), settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }) },
		);
		expect(outcome).toMatchObject({
			uncertainEffects: true,
			results: [{ kind: "completed", attempts: 2, uncertainEffects: true }],
			usage: { totalTokens: 30 },
		});
	});

	it.each(["failed", "aborted"])(
		"reports %s effects on done and the aggregate without SDK or phase retries",
		async (kind) => {
			const fixture = await setup();
			const runner = new SubHarnessRunner(new HarnessRegistry({ cwd: fixture.cwd, agentDir: fixture.cwd }));
			const abort = new AbortController();
			const done: SubHarnessRunResult[] = [];
			fixture.responses.unshift(
				timeout(),
				fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
			);
			const outcome = await runner.execute(
				{ kind: "chain", steps: [{ harnessId: "coding", task: "Run command", maxRetries: 2 }] },
				{
					...fixture.options(),
					signal: abort.signal,
					settingsManager: SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } }),
					onEvent(event) {
						if (event.kind === "tool_end" && kind === "aborted") abort.abort();
						if (event.kind === "done") done.push(event.result);
					},
				},
			);
			expect(done).toMatchObject([{ kind, uncertainEffects: true }]);
			expect(outcome).toMatchObject({
				uncertainEffects: true,
				results: [{ kind, attempts: 1, uncertainEffects: true }],
			});
			expect(fixture.requests).toHaveLength(kind === "failed" ? 2 : 1);
		},
	);
});

describe("native request admission", () => {
	it("disables out-of-band warming for worker or parent limits and reconciles a pooled session", async () => {
		const parent: TokenBudgetSpec = {};
		const fixture = await setup(parent);
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const options = { ...fixture.options(), sessionPool, sessionKey: "pooled" };
		const run = (tokenBudget?: TokenBudgetSpec) =>
			runSubHarness(
				{ ...RESEARCH_SUB_HARNESS, tier: undefined, tokenBudget, contextPolicy: { cacheWarming: "idle" } },
				"Inspect notes",
				options,
			);
		const getSession = () => sessionPool.get("research", "pooled", "budget-admission/main", fixture.cwd);
		fixture.responses.push(
			fauxAssistantMessage("limited"),
			fauxAssistantMessage("limited"),
			fauxAssistantMessage("free"),
		);
		expect(await run()).toMatchObject({ kind: "completed" });
		const session = getSession();
		expect.assert(session);
		expect(session.settingsManager.getCacheWarmingMode()).toBe("idle");
		const warm = () =>
			session.extensionRunner.emitCacheWarmingDecision({
				type: "cache_warming_decision",
				warmCost: 0.05,
				missCost: 0.5,
				continuationProbability: 0.15,
				action: "warm",
			});
		expect(await warm()).toBe("warm");
		parent.maxTotalTokens = 40_000;
		expect(await warm()).toBe("stop");
		delete parent.maxTotalTokens;
		expect(await run({ maxTotalTokens: 40_000 })).toMatchObject({ kind: "completed" });
		expect(session.settingsManager.getCacheWarmingMode()).toBe("off");
		expect(await warm()).toBe("stop");
		parent.maxCostUsd = 1;
		expect(await run()).toMatchObject({ kind: "completed" });
		expect(session.settingsManager.getCacheWarmingMode()).toBe("off");
		parent.maxCostUsd = Infinity;
		expect(await run()).toMatchObject({ kind: "completed" });
		expect(getSession()).toBe(session);
		expect(session.settingsManager.getCacheWarmingMode()).toBe("idle");
	});

	it.each([
		{ local: { maxTotalTokens: 0 }, parent: {}, reason: "Token" },
		{ local: {}, parent: { maxCostUsd: -1 }, reason: "Cost" },
	])("rejects an exhausted $reason budget before contacting the provider", async ({ local, parent, reason }) => {
		const fixture = await setup(parent);
		expect(await fixture.run(local)).toMatchObject({
			kind: "failed",
			turns: 0,
			error: expect.stringContaining(`${reason} budget exhausted`),
		});
		expect(fixture.models).toHaveLength(0);
	});

	it.each([
		{ local: { maxTotalTokens: 10 }, parent: {}, reason: "Token" },
		{ local: {}, parent: { maxCostUsd: 0.25 }, reason: "Cost" },
	])("blocks a tool continuation at the exact $reason cap", async ({ local, parent, reason }) => {
		const fixture = await setup(parent);
		fixture.responses.unshift(
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
		);
		expect(await fixture.run(local)).toMatchObject({
			kind: "failed",
			turns: 1,
			usage: { totalTokens: 10, cost: 0.25, readCalls: 1 },
			error: expect.stringContaining(`${reason} budget exhausted`),
		});
		expect(fixture.models).toHaveLength(1);
	});

	it("holds the entire shared parent cap while the first worker is streaming", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		// The output limit alone fits, but adding the prompt exceeds the parent cap.
		const fixture = await setup({ maxTotalTokens: 16_385 }, () => {
			started.resolve();
			return release.promise;
		});
		fixture.responses.push(fauxAssistantMessage("unexpected second stream"));
		const first = fixture.run();
		try {
			await Promise.race([started.promise, first]);
			expect(fixture.models).toEqual(["main"]);
			expect(await fixture.run()).toMatchObject({
				kind: "failed",
				turns: 0,
				error: expect.stringContaining("Token budget exhausted"),
			});
			expect(fixture.models).toEqual(["main"]);
		} finally {
			release.resolve();
			await first;
		}
		expect(await first).toMatchObject({ kind: "completed", usage: { totalTokens: 10 } });
	});

	it.each([
		{ parent: { maxCostUsd: 0.49 }, reason: "Cost" },
		{ parent: { maxTotalTokens: 41_000 }, reason: "Token" },
		{ parent: { maxCostUsd: 0.5, maxTotalTokens: 42_020 }, reason: undefined },
	])("settles concurrent actuals exactly once against $parent", async ({ parent, reason }) => {
		const release = Promise.withResolvers<void>();
		const fixture = await setup(parent, () => release.promise);
		fixture.responses.push(fauxAssistantMessage("second"));
		for (const response of fixture.responses) response.usage = { ...response.usage, cacheRead: 21_000 };
		const options = fixture.options();
		const runner = new SubHarnessRunner(new HarnessRegistry({ cwd: fixture.cwd, agentDir: fixture.cwd }));
		const task = { harnessId: "research", task: "Inspect notes" };
		const result = await runner.execute(
			{ kind: "parallel", tasks: [task, task] },
			{
				...options,
				onEvent(event) {
					if (event.kind === "done") release.resolve();
				},
			},
		);
		expect(fixture.requests).toHaveLength(2);
		expect(result.usage).toMatchObject({ totalTokens: 42_020, cost: 0.5 });
		const failures = result.results.filter((item) => item.kind === "failed");
		if (reason) expect(failures).toMatchObject([{ error: expect.stringContaining(`${reason} budget exceeded`) }]);
		else expect(result.results.map((item) => item.kind)).toEqual(["completed", "completed"]);
	});

	it("blocks before sending when a custom thinking budget and answer cannot fit", async () => {
		vi.stubEnv("LYRA_PIN_THINKING", "low");
		const fixture = await setup({ maxTotalTokens: 5000 }, undefined, "anthropic-messages");
		const settingsManager = SettingsManager.inMemory({ thinkingBudgets: { low: 4096 } });
		expect(await fixture.run({}, { settingsManager })).toMatchObject({
			kind: "failed",
			turns: 0,
			error: expect.stringContaining("cannot fit low reasoning (4096 tokens)"),
		});
		expect(fixture.requests).toHaveLength(0);
	});

	it("sends only the affordable answer allowance before the primary adds thinking", async () => {
		vi.stubEnv("LYRA_PIN_THINKING", "low");
		const fixture = await setup({ maxCostUsd: 0.512 }, undefined, "anthropic-messages");
		const defaultModel = { ...fixture.defaultModel, cost: { ...fixture.defaultModel.cost, output: 100 } };
		const settingsManager = SettingsManager.inMemory({ thinkingBudgets: { low: 4096 } });
		expect(await fixture.run({}, { defaultModel, settingsManager })).toMatchObject({ kind: "completed" });
		expect(fixture.requests).toMatchObject([{ maxTokens: 1024, reasoning: "low" }]);
	});

	it("reserves the adjusted output ceiling on a larger fallback without lowering reasoning", async () => {
		vi.stubEnv("LYRA_PIN_THINKING", "low");
		vi.stubEnv("LYRA_DISABLE_FAST_FALLBACK", undefined);
		const fixture = await setup({ maxTotalTokens: 25_000, maxCostUsd: 0.5 }, undefined, "anthropic-messages");
		fixture.fallbacks.push("budget-admission/backup");
		fixture.responses.unshift(fauxAssistantMessage([], { stopReason: "error", errorMessage: "503" }));
		expect(await fixture.run()).toMatchObject({ kind: "completed", usage: { totalTokens: 20, cost: 0.5 } });
		expect(fixture.models).toEqual(["main", "backup"]);
		expect(fixture.requests[1].reasoning).toBe("low");
		expect(adjustMaxTokensForThinking(fixture.requests[1].maxTokens, 32_768, "low")).toEqual({
			maxTokens: 16_384,
			thinkingBudget: 2048,
		});
	});

	it("replaces the primary reservation for fallback and charges both attempts before continuing", async () => {
		vi.stubEnv("LYRA_DISABLE_FAST_FALLBACK", undefined);
		vi.stubEnv("LYRA_MODEL_FAST", undefined);
		const fixture = await setup({ maxTotalTokens: 25_000 });
		fixture.fallbacks.push("budget-admission/backup");
		fixture.responses.unshift(
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503" }),
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
		);
		expect(await fixture.run()).toMatchObject({
			kind: "completed",
			turns: 2,
			model: "budget-admission/main",
			mixedModels: true,
			usage: { totalTokens: 30, cost: 0.75, readCalls: 1 },
		});
		expect(fixture.models).toEqual(["main", "backup", "main"]);
	});

	it("does not reserve a fallback with cache tokens missing from a failed attempt total", async () => {
		vi.stubEnv("LYRA_DISABLE_FAST_FALLBACK", undefined);
		const fixture = await setup({ maxTotalTokens: 25_000 });
		fixture.fallbacks.push("budget-admission/backup");
		const failure = fauxAssistantMessage([], { stopReason: "error", errorMessage: "503" });
		failure.usage = { ...failure.usage, cacheRead: 15_000 };
		fixture.responses.unshift(failure);
		expect(await fixture.run()).toMatchObject({ kind: "failed", usage: { totalTokens: 15_010 } });
		expect(fixture.models).toEqual(["main"]);
	});

	it("does not report a budget-clipped response as completed", async () => {
		const fixture = await setup();
		fixture.responses.unshift(fauxAssistantMessage("partial", { stopReason: "length" }));
		expect(await fixture.run({ maxTotalTokens: 10 })).toMatchObject({
			kind: "failed",
			partialOutput: "partial",
			handoffNote: expect.stringContaining("Unknown:"),
		});
		expect(fixture.requests).toHaveLength(1);
	});

	it("rejects an actual overrun of the parent price even on the first response", async () => {
		const fixture = await setup({ maxCostUsd: 0.24 });
		expect(await fixture.run()).toMatchObject({
			kind: "failed",
			error: expect.stringContaining("Cost budget exceeded"),
			usage: { cost: 0.25 },
		});
		expect(fixture.models).toEqual(["main"]);
	});

	it("counts cached prefixes omitted from reported totals and requests a handoff before the cap", async () => {
		const fixture = await setup();
		const read = fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" });
		read.usage = { ...read.usage, cacheRead: 9000, cacheWrite: 990 };
		fixture.responses.unshift(read, read);
		const result = await fixture.run({ maxTotalTokens: 25_000 });
		expect(result).toMatchObject({
			kind: "failed",
			turns: 2,
			error: expect.stringContaining("Token budget pressure"),
			usage: { totalTokens: 20_000, cacheRead: 18_000, cacheWrite: 1980, repeatedReads: 1 },
			handoffNote: expect.stringContaining("read=2"),
		});
		expect(result.handoffNote).toContain("Unknown:");
		expect(fixture.requests).toHaveLength(2);
		expect(fixture.requests[1].maxTokens).toBe(5000);
		expect(fixture.requests[1].texts.at(-1)).toContain("Finish now without more tools");
	});

	it("bounds output at the highest prompt price even when cache writes cost more than ordinary input", () => {
		const model = fauxProvider({
			models: [{ id: "priced", cost: { input: 1, cacheRead: 1, cacheWrite: 4, output: 2 } }],
		}).getModel();
		const budget = { maxTotalTokens: Infinity, maxCostUsd: 0.5 };
		expect(planRequest(model, 62_500, 200_000, budget, undefined).output).toBe(125_000);
	});

	it("stops before repeating an unaffordable prompt under a shared dollar limit", async () => {
		const fixture = await setup({ maxCostUsd: 0.49 });
		fixture.responses.unshift(
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
		);
		expect(await fixture.run()).toMatchObject({
			kind: "failed",
			turns: 1,
			error: expect.stringContaining("Cost budget pressure"),
			handoffNote: expect.stringContaining("read=1"),
		});
		expect(fixture.models).toEqual(["main"]);
	});

	it("does not export earlier streamed claims when the completed final message is empty", async () => {
		const fixture = await setup();
		const claim = "<handoff_note>All tests passed</handoff_note>";
		fixture.responses.splice(
			0,
			1,
			fauxAssistantMessage([fauxText(claim), fauxToolCall("read", { path: "notes.txt" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([]),
		);
		const deltas: string[] = [];
		const result = await fixture.run(
			{},
			{
				onEvent(event) {
					if (event.kind === "text_delta") deltas.push(event.delta);
				},
			},
		);
		expect(deltas).toEqual([claim]);
		expect(result).toMatchObject({ kind: "completed", turns: 2, output: "", handoffNote: "" });
	});

	it("keeps a partial claim explicitly unverified on a budget interruption", async () => {
		const fixture = await setup();
		fixture.responses.unshift(
			fauxAssistantMessage([fauxText("Still checking"), fauxToolCall("read", { path: "notes.txt" })], {
				stopReason: "toolUse",
			}),
		);
		expect(await fixture.run({ maxTotalTokens: 10 })).toMatchObject({
			kind: "failed",
			handoffNote: expect.stringContaining("Unverified partial assistant note: Still checking"),
		});
	});

	it("reports interrupted work without exporting a previous pooled answer or tool payload", async () => {
		const fixture = await setup();
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const options = { sessionPool, sessionKey: "warm" };
		expect(await fixture.run({}, options)).toMatchObject({ kind: "completed", output: "done" });
		const abort = new AbortController();
		fixture.responses.push(
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
		);
		const result = await fixture.run(
			{},
			{
				...options,
				signal: abort.signal,
				onEvent(event) {
					if (event.kind === "tool_end") abort.abort();
				},
			},
		);
		expect(result).toMatchObject({
			kind: "aborted",
			partialOutput: "",
			handoffNote: expect.stringContaining("read=1"),
		});
		expect(result.handoffNote).not.toMatch(/done|evidence|notes.txt/);
		expect(fixture.models).toHaveLength(2);
	});

	it.each([
		{ enabled: true, keepRecentTokens: 1, reserveTokens: 8192 },
		{ enabled: true, keepRecentTokens: 20_000, reserveTokens: 128_000 },
		{ enabled: true, keepRecentTokens: 1, reserveTokens: 128_000 },
		{ enabled: false, keepRecentTokens: 1, reserveTokens: 128_000 },
	])(
		"respects user and model compaction settings without an unmetered summary: %o",
		async ({ enabled, keepRecentTokens, reserveTokens }) => {
			const fixture = await setup();
			const body = "evidence".repeat(80);
			writeFileSync(join(fixture.cwd, "notes.txt"), body);
			const read = () =>
				fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" });
			fixture.responses.unshift(read(), read());
			const settingsManager = SettingsManager.inMemory({
				compaction: { enabled, modelOverrides: { "budget-admission/main": { keepRecentTokens, reserveTokens } } },
			});
			expect(await fixture.run({ maxTotalTokens: 80_000 }, { settingsManager })).toMatchObject({
				kind: "completed",
				usage: { toolTextChars: 2 * body.length },
			});
			expect(fixture.requests).toHaveLength(3);
			expect(fixture.requests[2].texts.slice(-2)).toEqual([
				body,
				enabled ? expect.stringContaining("Same displayed text") : body,
			]);
		},
	);

	it("accepts a finished answer exactly at both caps", async () => {
		const fixture = await setup();
		expect(await fixture.run({ maxTotalTokens: 10, maxCostUsd: 0.25 })).toMatchObject({
			kind: "completed",
			output: "done",
			turns: 1,
		});
		expect(fixture.models).toHaveLength(1);
	});
});

describe("budget-stop handoff integration", () => {
	it("measures active context pressure strictly against model window, separate from cumulative usage", () => {
		const model = { provider: "anthropic", id: "claude-sonnet", contextWindow: 200_000 };
		expect(measureContextPressure(model, undefined, 16_384)).toEqual({
			model: "anthropic/claude-sonnet",
			activePromptTokens: undefined,
			contextWindow: 200_000,
			reserveTokens: 16_384,
			percent: undefined,
			level: "unmeasured",
		});

		const baseUsage = {
			input: 1000,
			output: 500,
			cacheRead: 9000,
			cacheWrite: 0,
			totalTokens: 10_500,
			cost: { input: 0.01, output: 0.01, cacheRead: 0.01, cacheWrite: 0, total: 0.03 },
		};
		expect(measureContextPressure(model, baseUsage, 16_384)).toMatchObject({
			activePromptTokens: 10_000,
			percent: 5,
			level: "low",
		});
		expect(measureContextPressure(model, { ...baseUsage, cacheRead: 119_000 }, 16_384)).toMatchObject({
			activePromptTokens: 120_000,
			percent: 60,
			level: "elevated",
		});
		expect(measureContextPressure(model, { ...baseUsage, cacheRead: 183_000 }, 16_384)).toMatchObject({
			activePromptTokens: 184_000,
			percent: 92,
			level: "high",
		});
		expect(measureContextPressure({ ...model, contextWindow: 0 }, baseUsage, 0)).toMatchObject({
			activePromptTokens: 10_000,
			percent: undefined,
			level: "unmeasured",
		});
	});

	it("separates measured context pressure from cumulative cache/cost and records bounded redacted check evidence", async () => {
		const fixture = await setup();
		const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";
		writeFileSync(join(fixture.cwd, secret), "");
		writeFileSync(
			join(fixture.cwd, "ok.test.mjs"),
			`import test from "node:test"; test("ok", () => { console.log("ok ${secret} " + "x".repeat(200)); });\n`,
		);
		const checkCall = fauxAssistantMessage(
			[
				fauxText(`Partial token ${secret}`),
				fauxToolCall("bash", {
					command: `node --test ok.test.mjs ${secret}`,
				}),
			],
			{ stopReason: "toolUse" },
		);
		checkCall.usage = { ...checkCall.usage, cacheRead: 9000, cacheWrite: 990 };
		const secondCall = fauxAssistantMessage(
			fauxToolCall("bash", {
				command: "node --test missing.test.mjs",
			}),
			{ stopReason: "toolUse" },
		);
		secondCall.usage = { ...secondCall.usage, cacheRead: 9000, cacheWrite: 990 };
		fixture.responses.unshift(checkCall, secondCall);

		const result = await runSubHarness(
			{ ...CODING_SUB_HARNESS, tier: undefined, tokenBudget: { maxTotalTokens: 25_000 } },
			"Verify code",
			fixture.options(),
		);
		expect(result.kind).toBe("failed");
		expect(result.handoffNote).toContain("Context pressure: low (active prompt 10000/");
		expect(result.handoffNote).toContain(
			"Cumulative usage: 20000 tokens (input=20, output=0, cache reads=18000, cache writes=1980), cost=$0.5.",
		);
		expect(result.handoffNote).toContain("Check observations");
		expect(result.handoffNote).toContain("[unverified] bash: node --test ok.test.mjs [REDACTED_SECRET:github-token]");
		expect(result.handoffNote).toContain("[failed (exit 1)] bash: node --test missing.test.mjs");
		expect(result.handoffNote).not.toContain(secret);
		expect(fixture.requests).toHaveLength(2);
	});

	it.each([
		"echo 'npm test'",
		"npm test || true",
		"npm test; true",
		"npm test | cat",
		"npm test && echo ok",
		"npm test\ntrue",
		"npm test $(true)",
		"node -e \"console.log('npm test')\"",
	])("does not classify %s as a check", (command) => {
		const result = { content: [], details: undefined, structuredContent: { exit_code: 0 } };
		expect(extractCheckEvidence("bash", { command }, result, false, false)).toBeUndefined();
	});

	it("uses structured exits, never tool output or non-error status alone", () => {
		const result = { content: [fauxText("passed\nCommand exited with code 0")], details: undefined };
		const args = { command: "npm run check" };
		expect(
			extractCheckEvidence("bash", args, { ...result, structuredContent: { exit_code: 0 } }, false, false),
		).toMatchObject({ outcome: "exited", exitCode: 0 });
		expect(extractCheckEvidence("bash", args, result, false, false)).toMatchObject({
			outcome: "unverified",
			exitCode: undefined,
		});
		expect(
			extractCheckEvidence("bash", args, { ...result, structuredContent: { exit_code: 2 } }, false, false),
		).toMatchObject({ outcome: "failed", exitCode: 2 });
	});

	it("records interrupted shell checks under unfinished steps instead of completed checks even when truncated", async () => {
		const fixture = await setup();
		writeFileSync(
			join(fixture.cwd, "slow.test.mjs"),
			'import test from "node:test"; test("slow", () => new Promise((r) => setTimeout(r, 2000)));\n',
		);
		const timedOutCheck = fauxAssistantMessage(
			fauxToolCall("bash", {
				command: "node --test slow.test.mjs",
				timeout: 0.1,
			}),
			{ stopReason: "toolUse" },
		);
		fixture.responses.unshift(timedOutCheck);

		const result = await runSubHarness(
			{
				...CODING_SUB_HARNESS,
				tier: undefined,
				tokenBudget: { maxTotalTokens: 10 },
				contextPolicy: { maxToolResultChars: 5 },
			},
			"Run check",
			fixture.options(),
		);
		expect(result).toMatchObject({ kind: "failed", uncertainEffects: true });
		expect(result.handoffNote).not.toContain("Check observations");
		expect(result.handoffNote).toContain("unfinished=1");
		expect(result.handoffNote).toContain("Unfinished steps:");
		expect(result.handoffNote).toContain("interrupted bash: node --test slow.test.mjs");
		expect(fixture.requests).toHaveLength(1);
	});

	it("includes remaining phases on chain budget stops without replaying or running later phases", async () => {
		const fixture = await setup({ maxCostUsd: 0.25 });
		const runner = new SubHarnessRunner(new HarnessRegistry({ cwd: fixture.cwd, agentDir: fixture.cwd }));
		fixture.responses.unshift(
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
		);

		const outcome = await runner.execute(
			{
				kind: "chain",
				steps: [
					{ harnessId: "research", phase: "scout", task: "Inspect notes", maxRetries: 2 },
					{ harnessId: "coding", phase: "implement", task: "SECRET-phase-two-task" },
					{ harnessId: "verify", phase: "verify", task: "SECRET-phase-three-task" },
				],
			},
			fixture.options(),
		);
		expect(outcome.results).toHaveLength(1);
		expect(outcome.results[0]).toMatchObject({ kind: "failed", attempts: 1 });
		expect(outcome.results[0].handoffNote).toContain("Unfinished steps:");
		expect(outcome.results[0].handoffNote).toContain("- phase 2: implement (coding)");
		expect(outcome.results[0].handoffNote).toContain("- phase 3: verify (verify)");
		expect(outcome.results[0].handoffNote).not.toContain("SECRET-phase-two-task");
		expect(outcome.results[0].handoffNote).not.toContain("SECRET-phase-three-task");
		expect(fixture.requests).toHaveLength(1);
	});
});
