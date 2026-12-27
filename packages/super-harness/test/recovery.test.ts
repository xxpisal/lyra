import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderHealthTracker } from "../src/failover.ts";
import { type Performance, registerPerformance } from "../src/performance.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { SubHarnessRunner } from "../src/runner.ts";
import type { SubHarnessEvent } from "../src/types.ts";

const step = { harnessId: "recovery", task: "Check notes", maxRetries: 2 };
const path = "notes.txt";
const read = fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" });
const rateLimited = fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 429" });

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

	async function setup(maxTotalTokens = 120_000) {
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
			tokenBudget: { maxTotalTokens },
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
			fallbackModels: [`${fallback.getModel().provider}/${fallback.getModel().id}`],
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

	it("recovers after a read, billing each turn once across failover and chain retry", async () => {
		const { primary, fallback, options, events, billed, run } = await setup();
		primary.setResponses([read, rateLimited]);
		fallback.setResponses([
			fauxAssistantMessage("oops", { stopReason: "error", errorMessage: "Incomplete reply" }),
			fauxAssistantMessage("Recovered"),
		]);
		const outcome = await run();
		expect(outcome.results).toMatchObject([{ kind: "completed", attempts: 2, output: "Recovered" }]);
		expect(billed).toHaveLength(4);
		const [readTokens, limited, failed, recovered] = billed;
		const firstAttempt = readTokens + limited + failed;
		expect(events.filter((event) => event.kind === "done").map((event) => event.result.usage.totalTokens)).toEqual([
			readTokens + limited,
			firstAttempt,
			firstAttempt + recovered,
		]);
		expect(outcome.usage).toMatchObject({ totalTokens: firstAttempt + recovered, readCalls: 1 });
		expect(outcome.results[0].usage).toEqual(outcome.usage);
		expect(options.performance.record.mock.calls).toMatchObject([
			[{ kind: "completed", attempts: 2, usage: outcome.usage }, expect.any(Number)],
		]);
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
				fauxAssistantMessage("fail", { stopReason: "error", errorMessage: "Incomplete reply" }),
				fauxAssistantMessage("ok"),
			]);
			const outcome = await runner.execute(
				{ kind: "chain", steps: [routineStep] },
				{ ...options, performance, defaultModel: primary.getModel() },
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

	it("enforces the cumulative token cap during a retry and stops before another attempt", async () => {
		const { primary, billed, run } = await setup(1800);
		const text = "x".repeat(4000);
		primary.setResponses([
			fauxAssistantMessage(text, { stopReason: "error", errorMessage: "Incomplete reply" }),
			fauxAssistantMessage(text),
		]);
		const outcome = await run();
		expect(billed).toHaveLength(2);
		expect(Math.max(...billed)).toBeLessThan(1800);
		expect(outcome.usage.totalTokens).toBe(billed[0] + billed[1]);
		expect(outcome.results).toMatchObject([
			{ kind: "failed", attempts: 2, error: expect.stringContaining("Token budget exceeded") },
		]);
	});

	it("uses the performance selection for an unpinned fast task and records its result", async () => {
		const { primary, fallback, options, run } = await setup();
		options.performance.select.mockReturnValue(fallback.getModel());
		fallback.setResponses([fauxAssistantMessage("Selected")]);
		const outcome = await run();
		expect(options.performance.select).toHaveBeenCalledWith(
			expect.objectContaining({ id: step.harnessId }),
			step.task,
			expect.arrayContaining([expect.objectContaining({ provider: fallback.getModel().provider })]),
			options.defaultModel,
		);
		expect(primary.state.callCount).toBe(0);
		expect(outcome.results).toMatchObject([{ kind: "completed", output: "Selected", attempts: 1 }]);
		expect(options.performance.record).toHaveBeenCalledTimes(1);
		expect(options.performance.record.mock.calls[0][1]).toBeGreaterThanOrEqual(0);
	});
});
