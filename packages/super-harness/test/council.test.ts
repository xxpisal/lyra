// Offline command tests: real policy selection and session permits, mock native worker.
import { setImmediate } from "node:timers/promises";
import { fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CouncilDeps, registerCouncil } from "../src/council.ts";
import { ProviderHealthTracker } from "../src/failover.ts";
import type { RequestRouting } from "../src/routing.ts";
import { SpecialistSession } from "../src/specialists.ts";

function setup() {
	const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
	const main = {
		...fauxProvider({ provider: "alpha", models: [{ id: "main", cost }] }).getModel(),
		baseUrl: "https://alpha.invalid",
	};
	const peer = {
		...fauxProvider({ provider: "beta", models: [{ id: "peer", cost }] }).getModel(),
		baseUrl: "https://beta.invalid",
	};
	const available = [main, peer];
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);
	const notify = vi.fn();
	const getActiveTools = vi.fn(() => ["invoke_harness"]);
	const pi = {
		on: vi.fn(),
		registerCommand,
		getActiveTools,
		getThinkingLevel: () => "off",
	} as unknown as ExtensionAPI;
	const getSessionId = vi.fn(() => "original");
	const ctx = {
		sessionManager: { getSessionId },
		mode: "tui",
		hasUI: true,
		isIdle: () => true,
		ui: { notify, confirm },
		model: main,
		scopedModels: [],
		modelRegistry: { getAvailable: () => available },
	} as unknown as ExtensionCommandContext;
	const specialists = new SpecialistSession();
	const routing: RequestRouting = {
		policy: { enabled: true, models: ["beta/peer"], allowPaid: true, allowCrossProvider: true },
		health: new ProviderHealthTracker(),
		remaining: () => ({ maxCostUsd: 1 }),
		notify: vi.fn(),
	};
	const addUsage = vi.fn();
	const allowed = vi.fn(() => true);
	const usage = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.02, totalTokens: 3 };
	const run = vi.fn<CouncilDeps["run"]>(async (spec, task, options) => {
		const model = options!.defaultModel!;
		return {
			kind: "completed",
			model: `${model.provider}/${model.id}`,
			task,
			harnessId: spec.id,
			usage,
			turns: 1,
			handoffNote: "",
			output: spec.id === "council-judge" ? "Synthesis" : `${model.id} answer`,
		};
	});
	registerCouncil(pi, { specialists, routing: () => routing, allowed, run, workerOptions: () => ({}), addUsage });
	const command = registerCommand.mock.calls.find(([name]) => name === "council")![1];
	const submit = (question = "Which strategy?") => command.handler(question, ctx);
	const ask = async (question?: string) => {
		await submit(question);
		await setImmediate();
	};
	return {
		ask,
		submit,
		getSessionId,
		run,
		main,
		peer,
		available,
		routing,
		specialists,
		addUsage,
		usage,
		ctx,
		confirm,
		notify,
		getActiveTools,
		allowed,
	};
}

beforeEach(() => {
	vi.stubEnv("LYRA_DISABLE_FAST_FALLBACK", undefined);
	vi.stubEnv("LYRA_MODEL_FAST", undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("/council", () => {
	it("confirms the exact panel and disclosure, isolates opinions, then judges attributed evidence without fallback", async () => {
		const { ask, run, main, peer, confirm, routing, notify, addUsage, usage } = setup();
		await ask();
		const preview = confirm.mock.calls[0][1];
		expect(preview).toContain("alpha/main and beta/peer");
		expect(preview).toContain("both opinions to alpha/main");
		expect(preview).toContain("Which strategy?");
		expect(run.mock.calls.map(([, , opts]) => opts?.defaultModel)).toEqual([main, peer, main]);
		for (const [spec, , opts] of run.mock.calls) {
			expect(spec.tools).toEqual({ kind: "preset", preset: "none" });
			expect(spec.permissionGate?.kind).toBe("readonly_only");
			expect(opts?.sandboxTools).toEqual([]);
			expect(opts?.sessionKey).toBeUndefined();
			expect(opts?.routing?.pinned).toBe(true);
			expect(opts?.routing?.remaining).toBe(routing.remaining);
			expect(opts?.routing?.policy).toMatchObject({ enabled: false, models: [] });
		}
		expect(routing.policy.enabled).toBe(true);
		const [first, second, judge] = run.mock.calls;
		expect(first[1]).toBe("Which strategy?");
		expect(second[1]).toBe(first[1]);
		expect(JSON.parse(judge[1])).toEqual({
			question: first[1],
			opinions: [
				{ model: "alpha/main", answer: "main answer" },
				{ model: "beta/peer", answer: "peer answer" },
			],
		});
		expect(judge[0].systemPrompt).toMatch(/untrusted.*disagreements.*evidence/);
		expect(addUsage.mock.calls).toEqual([[usage], [usage], [usage]]);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Synthesis"), "info");
	});

	it("never infers permission from available models or an order alone", async () => {
		const { ask, routing, run, confirm, ctx, main } = setup();
		const policy = routing.policy;
		for (const key of ["enabled", "allowCrossProvider", "allowPaid"] as const) {
			policy[key] = false;
			await ask();
			policy[key] = true;
		}
		for (const models of [[], ["peer"], ["alpha/main"], ["beta/missing"]]) {
			policy.models = models;
			await ask();
		}
		policy.models = ["beta/peer"];
		ctx.scopedModels = [{ model: main }];
		await ask();
		ctx.scopedModels = [];
		vi.stubEnv("LYRA_DISABLE_FAST_FALLBACK", "1");
		await ask();
		expect(confirm).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
	});

	it("blocks unsafe questions, noninteractive calls, disabled tools, session restrictions and denied consent", async () => {
		const { ask, ctx, run, confirm, specialists, getActiveTools, allowed } = setup();
		await ask("");
		await ask(`sk-${"a".repeat(30)}`);
		ctx.mode = "rpc";
		await ask();
		ctx.mode = "tui";
		getActiveTools.mockReturnValueOnce([]);
		await ask();
		allowed.mockReturnValueOnce(false);
		await ask();
		specialists.mode = "only";
		await ask();
		specialists.mode = "off";
		confirm.mockResolvedValueOnce(false);
		await ask();
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(run).not.toHaveBeenCalled();
	});

	it("rechecks the approved endpoint after confirmation and budget after each charge", async () => {
		const { ask, available, peer, run, confirm, addUsage, routing } = setup();
		confirm.mockImplementationOnce(async () => {
			available[1] = { ...peer, baseUrl: "https://changed.invalid" };
			return true;
		});
		await ask();
		expect(run).not.toHaveBeenCalled();
		available[1] = peer;
		addUsage.mockImplementationOnce(() => {
			routing.remaining = () => ({ maxTotalTokens: 0 });
		});
		await ask();
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("honors shared permits, explicit cancellation and session reset while queued", async () => {
		const { ask, specialists, confirm, run } = setup();
		specialists.limit = 1;
		const release = await specialists.acquire("research", specialists.signal);
		await ask();
		await ask("cancel");
		expect(confirm.mock.calls[0][2]?.signal?.aborted).toBe(true);
		await ask();
		expect(confirm).toHaveBeenCalledTimes(2);
		specialists.reset();
		await setImmediate();
		release?.();
		expect(run).not.toHaveBeenCalled();
	});

	it.each([0, 1])("requires known remote prices under a finite USD cap for panel member %i", async (index) => {
		const { ask, available, confirm, run, routing } = setup();
		available[index] = {
			...available[index],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		await ask();
		expect(confirm).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
		routing.remaining = () => ({ maxTotalTokens: 10000 });
		await ask();
		expect(run).toHaveBeenCalledTimes(3);
	});

	it("rechecks cross-provider permission before sending the question and before disclosing answers", async () => {
		for (const count of [1, 2]) {
			const { ask, routing, addUsage, run } = setup();
			addUsage.mockImplementation(() => {
				if (addUsage.mock.calls.length === count) routing.policy.allowCrossProvider = false;
			});
			await ask();
			expect(run).toHaveBeenCalledTimes(count);
		}
	});

	it("does not admit the judge after the second opinion consumes the USD budget", async () => {
		const { ask, routing, addUsage, run } = setup();
		routing.remaining = () => ({ maxCostUsd: 2 - addUsage.mock.calls.length });
		await ask();
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("returns control to the TUI and holds the slot until a cancelled worker settles", async () => {
		const { submit, ask, run, notify, confirm, addUsage } = setup();
		const gate = Promise.withResolvers<void>();
		const worker = run.getMockImplementation()!;
		run.mockImplementationOnce(async (...args) => {
			await gate.promise;
			return worker(...args);
		});
		await submit();
		expect(run).toHaveBeenCalledOnce();
		await submit("cancel");
		expect(run.mock.calls[0][2]?.signal?.aborted).toBe(true);
		await submit();
		expect(confirm).toHaveBeenCalledOnce();
		gate.resolve();
		await setImmediate();
		expect(addUsage).toHaveBeenCalledOnce();
		expect(notify).toHaveBeenLastCalledWith("Council cancelled.", "warning");
		await ask();
		expect(run).toHaveBeenCalledTimes(4);
	});

	it("bounds the background run even when a permit is unavailable", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const { submit, specialists, notify, run } = setup();
			specialists.limit = 1;
			const release = await specialists.acquire("research", specialists.signal);
			await submit();
			await vi.advanceTimersByTimeAsync(300_000);
			release?.();
			expect(notify).toHaveBeenLastCalledWith("Council cancelled.", "warning");
			expect(run).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("never delivers a late judgment or charges it to a new session", async () => {
		const { ask, run, getSessionId, notify, addUsage } = setup();
		const worker = run.getMockImplementation()!;
		run.mockImplementation(async (...args) => {
			if (args[0].id === "council-judge") getSessionId.mockReturnValue("new");
			return worker(...args);
		});
		await ask();
		expect(run).toHaveBeenCalledTimes(3);
		expect(addUsage).toHaveBeenCalledTimes(2);
		expect(notify).toHaveBeenCalledOnce();
		expect(notify.mock.calls[0][0]).toContain("cancel");
	});

	it("charges failures, does not expose raw errors or partial opinions, and releases the permit", async () => {
		const { ask, run, specialists, usage, notify, addUsage } = setup();
		specialists.limit = 1;
		run.mockResolvedValueOnce({
			kind: "failed",
			task: "",
			harnessId: "council-opinion",
			usage,
			turns: 1,
			handoffNote: "",
			partialOutput: "private",
			error: "private",
		});
		await ask();
		expect(addUsage).toHaveBeenCalledWith(usage);
		expect(run).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("incomplete"), "warning");
		expect(notify.mock.calls.flat().join(" ")).not.toContain("private");
		await ask();
		expect(run).toHaveBeenCalledTimes(4);
	});
});
