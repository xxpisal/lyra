import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderHealthTracker } from "../src/failover.ts";
import { type Performance, registerPerformance } from "../src/performance.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { SubHarnessRunner } from "../src/runner.ts";
import type { SubHarnessEvent, TokenBudgetSpec } from "../src/types.ts";

const step = { harnessId: "recovery", task: "Check notes", maxRetries: 2 };
const path = "notes.txt";
const read = fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" });
const rateLimited = fauxAssistantMessage([], { stopReason: "error", errorMessage: "HTTP 429" });

describe("SubHarnessRunner recovery", () => {
	let cwd: string;
	let runner: SubHarnessRunner;

	beforeEach(() => {
		vi.stubEnv("LYRA_MODEL_FAST", undefined);
		cwd = mkdtempSync(join(tmpdir(), "pi-recovery-"));
		writeFileSync(join(cwd, path), "original");
	});

	afterEach(() => {
		runner.disposeSessions();
		rmSync(cwd, { recursive: true, force: true });
		vi.unstubAllEnvs();
	});

	async function setup(tokenBudget: TokenBudgetSpec = { maxTotalTokens: 120_000 }) {
		const agentDir = join(cwd, "agent");
		mkdirSync(agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		runner = new SubHarnessRunner(registry);
		const registered = registry.registerEphemeral({
			id: step.harnessId,
			name: "Recovery",
			description: "Check notes",
			domains: ["notes"],
			systemPrompt: "Check notes.",
			tier: "fast",
			tools: { kind: "allowlist", tools: ["read", "write"] },
			permissionGate: { kind: "ask_first", tools: ["read"] },
			tokenBudget,
		});
		expect(registered.kind).toBe("ok");
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const primary = fauxProvider({ provider: "faux-recovery-primary" });
		const fallback = fauxProvider({ provider: "faux-recovery-fallback" });
		const billed: number[] = [];
		for (const faux of [primary, fallback]) {
			const model = faux.getModel();
			modelRuntime.registerProvider(model.provider, {
				baseUrl: model.baseUrl,
				apiKey: "faux-key",
				api: faux.api,
				models: faux.models.map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) => ({
					id,
					name,
					reasoning,
					input,
					cost,
					contextWindow,
					maxTokens,
				})),
				streamSimple: (selected, context, options) => {
					const stream = faux.provider.streamSimple(selected, context, options);
					void stream.result().then(({ usage }) => {
						billed.push(usage.totalTokens);
					});
					return stream;
				},
			});
		}
		const events: SubHarnessEvent[] = [];
		const confirm = vi.fn(async () => true);
		const performance = {
			select: vi.fn<Performance["select"]>((_spec, _task, _available, baseline) => baseline),
			record: vi.fn<Performance["record"]>(),
		};
		const options = {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel: primary.getModel(),
			settingsManager: SettingsManager.inMemory(),
			providerHealth: new ProviderHealthTracker(),
			fallbackPolicy: {
				enabled: true,
				allowPaid: true,
				allowCrossProvider: true,
				models: [`${fallback.getModel().provider}/${fallback.getModel().id}`],
			},
			performance,
			confirm,
			onEvent: (event: SubHarnessEvent) => events.push(event),
		};
		const run = () => runner.execute({ kind: "chain", steps: [step] }, options);
		return { primary, fallback, options, events, billed, run };
	}

	it("does not fail over or retry after a write", async () => {
		const { primary, fallback, run } = await setup();
		primary.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path, content: "changed" }), { stopReason: "toolUse" }),
			rateLimited,
		]);
		const outcome = await run();
		expect(readFileSync(join(cwd, path), "utf8")).toBe("changed");
		expect(outcome.results).toMatchObject([{ kind: "failed", attempts: 1, error: expect.stringContaining("429") }]);
		expect(primary.state.callCount).toBe(2);
		expect(fallback.state.callCount).toBe(0);
	});

	it("honors rejection of a read on a reused session without rerouting or replaying it", async () => {
		const { primary, fallback, options, events } = await setup();
		primary.setResponses([fauxAssistantMessage("Ready"), read, rateLimited]);
		options.confirm.mockResolvedValue(false);
		const pooled = { ...options, sessionKey: "notes" };
		const warm = await runner.execute({ kind: "single", task: step }, pooled);
		expect(warm.results[0].kind).toBe("completed");
		const outcome = await runner.execute({ kind: "chain", steps: [step] }, pooled);
		expect(options.performance.select).not.toHaveBeenCalled();
		expect(options.confirm).toHaveBeenCalledTimes(1);
		expect(events).toContainEqual(expect.objectContaining({ kind: "tool_blocked", toolName: "read" }));
		expect(outcome.results).toMatchObject([{ kind: "failed", attempts: 1, error: expect.stringContaining("429") }]);
		expect(primary.state.callCount).toBe(3);
		expect(fallback.state.callCount).toBe(0);
	});

	it("charges a failed attempt and its replacement exactly once in the same turn", async () => {
		const { primary, fallback, options, events, billed, run } = await setup();
		primary.setResponses([rateLimited]);
		fallback.setResponses([fauxAssistantMessage("Recovered")]);
		const outcome = await run();
		expect(outcome.results).toMatchObject([{ kind: "completed", attempts: 1, turns: 1, output: "Recovered" }]);
		expect(billed).toHaveLength(2);
		expect(events.filter((event) => event.kind === "done")).toHaveLength(1);
		expect(outcome.usage.totalTokens).toBe(billed[0] + billed[1]);
		expect(outcome.results[0].usage).toEqual(outcome.usage);
		expect(options.performance.record.mock.calls).toMatchObject([
			[{ kind: "completed", attempts: 1, usage: outcome.usage }, expect.any(Number)],
		]);
	});

	it("does not multiply the replacement by the chain retry count", async () => {
		const { primary, fallback, billed, run } = await setup();
		primary.setResponses([rateLimited]);
		fallback.setResponses([rateLimited]);
		const result = await run();
		expect(result.results).toMatchObject([{ kind: "failed", attempts: 1, turns: 1 }]);
		expect(billed).toHaveLength(2);
		expect(result.usage.totalTokens).toBe(billed[0] + billed[1]);
	});

	it("never routes around an explicit tier override", async () => {
		const { primary, fallback, run } = await setup();
		vi.stubEnv("LYRA_MODEL_FAST", "faux-recovery-primary/faux-1");
		primary.setResponses([rateLimited]);
		const outcome = await run();
		expect(outcome.results).toMatchObject([{ kind: "failed", attempts: 1 }]);
		expect(primary.state.callCount).toBe(1);
		expect(fallback.state.callCount).toBe(0);
	});

	it("records a retried routine phase once without admitting it to adaptive routing evidence", async () => {
		const { primary, fallback, options } = await setup();
		const registerCommand = vi.fn();
		const performance = registerPerformance({
			registerCommand,
			on: vi.fn(),
		} as unknown as Parameters<typeof registerPerformance>[0]);
		const command = registerCommand.mock.calls[0][1];
		const notify = vi.fn();
		await command.handler("adaptive on", {
			cwd,
			getContextUsage: () => undefined,
			ui: { notify },
		});
		const routineStep = { harnessId: step.harnessId, task: "Find notes", maxRetries: 1 };
		const fastModel = fallback.getModel();
		for (let i = 0; i < 5; i++) {
			primary.setResponses([
				fauxAssistantMessage([], { stopReason: "error", errorMessage: "Incomplete reply" }),
				fauxAssistantMessage("ok"),
			]);
			const outcome = await runner.execute(
				{ kind: "chain", steps: [routineStep] },
				{ ...options, fallbackPolicy: undefined, performance, defaultModel: primary.getModel() },
			);
			expect(outcome.results).toMatchObject([{ kind: "completed", attempts: 2 }]);
		}
		notify.mockClear();
		await command.handler("", { cwd, getContextUsage: () => undefined, ui: { notify } });
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("5/5 completed"), "info");
		expect(
			performance.select(
				{
					...step,
					id: step.harnessId,
					name: "Recovery",
					description: "",
					domains: [],
					systemPrompt: "",
					tier: "fast",
					tools: { kind: "allowlist", tools: ["read"] },
					source: { kind: "ephemeral", createdBy: "test", createdAt: "2026-01-01T00:00:00.000Z" },
				},
				"Find notes",
				[primary.getModel(), fastModel],
				primary.getModel(),
			),
		).toBe(primary.getModel());
	});

	it("enforces the cumulative token cap after a pre-output failure before another retry", async () => {
		const cap = 1800;
		const { primary, billed, options } = await setup({ maxTotalTokens: cap });
		const failure = fauxAssistantMessage([], { stopReason: "error", errorMessage: "Incomplete reply" });
		primary.setResponses([failure, failure]);
		const outcome = await runner.execute(
			{ kind: "chain", steps: [{ ...step, task: "x".repeat(4000) }] },
			{ ...options, fallbackPolicy: undefined },
		);
		expect(billed).toHaveLength(2);
		expect(Math.max(...billed)).toBeLessThan(cap);
		expect(outcome.usage.totalTokens).toBe(billed[0] + billed[1]);
		expect(outcome.results).toMatchObject([
			{ kind: "failed", attempts: 2, error: expect.stringContaining("Token budget exceeded") },
		]);
	});

	it("keeps the chain replay guard for non-text output with routing disabled", async () => {
		const { primary, options, run } = await setup();
		options.fallbackPolicy.enabled = false;
		primary.setResponses([
			fauxAssistantMessage(fauxThinking("started"), { stopReason: "error", errorMessage: "Incomplete reply" }),
		]);
		const outcome = await run();
		expect(outcome.results).toMatchObject([{ kind: "failed", attempts: 1, error: "Incomplete reply" }]);
	});

	it("does not replay partial output even when a chain requests retries", async () => {
		const { primary, billed, run } = await setup({ maxTotalTokens: 1800 });
		const text = "x".repeat(4000);
		primary.setResponses([
			fauxAssistantMessage(text, { stopReason: "error", errorMessage: "Incomplete reply" }),
			fauxAssistantMessage(text),
		]);
		const outcome = await run();
		expect(billed).toHaveLength(1);
		expect(outcome.usage.totalTokens).toBe(billed[0]);
		expect(outcome.results).toMatchObject([{ kind: "failed", attempts: 1, error: "Incomplete reply" }]);
	});

	it.each([{ maxCostUsd: 1 }, { maxTotalTokens: 120_000 }])(
		"skips performance selection and uses the baseline with a finite budget %o",
		async (budget) => {
			const { primary, fallback, options, run } = await setup(budget);
			options.performance.select.mockReturnValue(fallback.getModel());
			primary.setResponses([fauxAssistantMessage("Baseline")]);
			const outcome = await run();
			expect(options.performance.select).not.toHaveBeenCalled();
			expect(primary.state.callCount).toBe(1);
			expect(fallback.state.callCount).toBe(0);
			expect(outcome.results).toMatchObject([{ kind: "completed", output: "Baseline", attempts: 1 }]);
		},
	);

	it("does not allow performance selection to bypass the approved same-provider set", async () => {
		const { primary, fallback, options, run } = await setup({});
		options.performance.select.mockReturnValue(fallback.getModel());
		primary.setResponses([fauxAssistantMessage("Selected")]);
		const outcome = await run();
		expect(options.performance.select).toHaveBeenCalledWith(
			expect.objectContaining({ id: step.harnessId }),
			step.task,
			[options.defaultModel],
			options.defaultModel,
		);
		expect(primary.state.callCount).toBe(1);
		expect(fallback.state.callCount).toBe(0);
		expect(outcome.results).toMatchObject([{ kind: "completed", output: "Selected", attempts: 1 }]);
		expect(options.performance.record).toHaveBeenCalledTimes(1);
		expect(options.performance.record.mock.calls[0][1]).toBeGreaterThanOrEqual(0);
	});
});
