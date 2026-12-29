// Offline tests of the session dashboard and model selection boundaries.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	type Model,
} from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionCommandContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveRun } from "../src/benchmark/history.ts";
import { tasks } from "../src/benchmark/tasks.ts";
import { ProviderHealthTracker } from "../src/failover.ts";
import { registerPerformance } from "../src/performance.ts";
import { type RunSubHarnessOptions, runSubHarness } from "../src/runner.ts";
import type { SubHarnessRunResult, SubHarnessSpec } from "../src/types.ts";

const spec: SubHarnessSpec = {
	id: "research",
	name: "Research",
	description: "",
	domains: [],
	systemPrompt: "",
	tier: "fast",
	tools: { kind: "preset", preset: "readonly" },
	source: { kind: "builtin" },
};
const task = "List the files";
const baseline: Model<Api> = { ...fauxProvider().getModel(), id: "one-mini", provider: "offline" };
const other = { ...baseline, id: "two-flash" };

function result(model = baseline, kind: SubHarnessRunResult["kind"] = "completed"): SubHarnessRunResult {
	const common = {
		harnessId: spec.id,
		task,
		model: `${model.provider}/${model.id}`,
		turns: 1,
		handoffNote: "private",
		usage: {
			input: 8,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10,
			cost: 0.01,
			peakPromptTokens: 8,
			repeatedReads: 1,
		},
	};
	switch (kind) {
		case "completed":
			return { ...common, kind, output: "private" };
		case "failed":
			return { ...common, kind, error: "private", partialOutput: "" };
		case "aborted":
			return { ...common, kind, partialOutput: "" };
	}
}

function fixture(cwd: string, extras?: Parameters<typeof registerPerformance>[1]) {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const on = vi.fn<(event: string, callback: () => void) => void>();
	const perf = registerPerformance({ registerCommand, on } as unknown as ExtensionAPI, extras);
	const [name, command] = registerCommand.mock.calls[0];
	expect(name).toBe("performance");
	const notify = vi.fn<(text: string) => void>();
	const ctx = { cwd, ui: { notify }, getContextUsage: () => ({ percent: 82 }) };
	async function run(args = "") {
		await command.handler(args, ctx as unknown as ExtensionCommandContext);
		return notify.mock.calls.at(-1)?.[0];
	}
	function train(candidate = other, count = 5) {
		for (let i = 0; i < count; i++) {
			perf.record(result(baseline), 100);
			perf.record(result(candidate), 50);
		}
	}
	return { ...perf, run, train, start: on.mock.calls[0][1] };
}

describe("session performance", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "performance-"));
	});
	afterEach(() => rmSync(cwd, { recursive: true, force: true }));

	it("reports bounded session metrics without exposing run text", async () => {
		const p = fixture(cwd);
		p.record(result(), 20);
		p.record(result(other, "failed"), 40);
		p.record(result(other, "aborted"), 30);
		const report = await p.run();
		for (const text of [
			"Completion is not correctness",
			"1/3 completed, 1 failed, 1 aborted",
			"30 ms",
			"30 tokens",
			"$0.030000",
			"peak prompt 8",
			"3 repeated reads",
			"82.0% used",
		])
			expect(report).toContain(text);
		expect(report).not.toContain("private");
		expect(await fixture(cwd).run()).toContain("0/0 completed");
		p.train(other, 100);
		expect(await p.run()).toContain("128/128 completed");
	});

	it("shows nearest-rank latency, prompt cache share and single-attempt profiles independently of routing", async () => {
		const extras = { budget: vi.fn(() => "Budget remaining"), interventions: vi.fn(() => "Interventions today") };
		const p = fixture(cwd, extras);
		expect(await p.run()).toContain("P50 n/a | P90 n/a");
		for (const ms of [100, 7, 5, 2, 10, 8, 1, 9, 4, 3]) {
			const run = result(ms === 100 ? other : baseline);
			p.record(
				{
					...run,
					task: "Review the design",
					attempts: ms === 100 ? 2 : 1,
					usage: { ...run.usage, cacheRead: 10, cacheWrite: 2, totalTokens: 22 },
				},
				ms,
			);
		}
		const report = await p.run();
		for (const text of [
			"P50 5 ms | P90 10 ms",
			"Input 80, output 20, cache read 100, cache write 20",
			"cache share of prompt (reads): 50.0%",
			"offline/one-mini: 9/9 completed",
			"Budget remaining",
			"Interventions today",
		])
			expect(report).toContain(text);
		expect(report).not.toContain(other.id);
		expect(report).not.toContain("Review the design");
		expect(p.adaptiveEnabled?.()).toBe(false);
		await p.run("adaptive on");
		expect(p.adaptiveEnabled?.()).toBe(true);
		expect(extras.budget).toHaveBeenCalledTimes(2);
		p.start();
		expect(p.adaptiveEnabled?.()).toBe(false);
	});

	it("reads only the latest virtual correctness and tolerates malformed history", async () => {
		const p = fixture(cwd);
		for (const model of ["first", "latest"]) {
			saveRun(cwd, {
				suite: "engineering-v1",
				model,
				thinking: "low",
				date: new Date().toISOString(),
				trials: tasks.flatMap(({ id }) =>
					(["pi", "lyra"] as const).map((arm) => ({
						arm,
						task: id,
						status: arm === "pi" ? ("failed" as const) : ("passed" as const),
						regression: false,
						tokens: 1,
						cost: 0.25,
						elapsedMs: 1,
						requests: 1,
						delegations: 0,
					})),
				),
			});
		}
		const report = await p.run();
		expect(report).toContain(`latest): Pi 0/${tasks.length} vs Lyra ${tasks.length}/${tasks.length} passed`);
		expect(report).not.toContain("first");
		expect(report).toContain("Verified benchmark efficiency");
		expect(report).toContain("cost per pass n/a");
		expect(report).toContain("cost per pass $0.250000");
		writeFileSync(join(cwd, ".pi/benchmarks.json"), "invalid");
		expect(await p.run()).toContain("unavailable");
	});

	it("requires explicit opt-in and gives context and failure advice without replaying input", async () => {
		const p = fixture(cwd);
		await p.run("adaptive on extra");
		expect(p.guidance(task)).toBe("");
		await p.run("adaptive on");
		p.record(result(other, "failed"), 5);
		expect(p.guidance(task)).toContain("direct");
		const advice = p.guidance("Review private security design");
		for (const text of ["specialist", "diagnose", "Context pressure"]) expect(advice).toContain(text);
		expect(advice).not.toContain("private");
		p.start();
		expect(p.guidance(task)).toBe("");
		expect(await p.run()).toContain("0/0 completed");
	});

	it("suggests a focused route without relaxing required checks", async () => {
		const p = fixture(cwd);
		await p.run("adaptive on");
		for (const [prompt, plan] of [
			["What is a closure?", "direct answer"],
			["Where is checkout defined?", "direct tools for a focused lookup"],
			["Please debug the parser", "one specialist (coding)"],
			["Trace the render path", "one specialist (research)"],
			["Run the unit tests", "one specialist (verify)"],
			["Review the latest diff", "one specialist (reviewer)"],
		]) {
			const advice = p.guidance(prompt);
			expect(advice).toBe(p.guidance(prompt));
			for (const text of [plan, "explicit routes", "uncertainty", "verification, review and security"]) {
				expect(advice).toContain(text);
			}
			expect(advice).not.toContain(prompt);
		}
	});

	it("prioritizes risk, dependencies, uncertainty and user routes over shortcuts", async () => {
		const p = fixture(cwd);
		await p.run("adaptive on");
		for (const prompt of [
			"Explain the API schema",
			"Where are credentials stored?",
			"Change persistent data in one file",
			"Refactor across the client and server",
			"Design the parser then implement it",
		]) {
			const advice = p.guidance(prompt);
			for (const text of [
				"Coordinate specialists",
				"only independent",
				"verify and reviewer",
				"read-only security",
			]) {
				expect(advice).toContain(text);
			}
			expect(advice).not.toContain("direct");
		}
		expect(p.guidance("Find the unknown cause")).toContain("Resolve uncertainty");
		for (const prompt of [
			"Use research: list files",
			"Explain checkout via coding",
			"@reviewer check security",
			"Continue",
		]) {
			expect(p.guidance(prompt)).toBe("");
		}
	});

	it("observes each eligible prompt once per intervention and expires signals after ten runs", async () => {
		const observe = vi.fn<(id: string, triggered: boolean) => void>();
		const p = fixture(cwd, { budget: () => "", interventions: () => "", observe });
		const clean = result();
		clean.usage.repeatedReads = 0;
		p.guidance(task);
		await p.run("adaptive on");
		p.guidance("  ");
		p.record({ ...result(other, "aborted"), usage: clean.usage }, 5);
		expect(observe).not.toHaveBeenCalled();
		function check(prompt: string, fired: string[]) {
			const advice = p.guidance(prompt);
			const calls = [
				["routing-advice", advice.includes("Adaptive advice")],
				["failure-nudge", advice.includes("diagnose")],
				["context-nudge", advice.includes("Context pressure")],
			];
			expect(observe.mock.calls).toEqual(calls);
			expect(calls.filter(([, triggered]) => triggered).map(([id]) => id)).toEqual(fired);
			observe.mockClear();
		}
		check(task, ["routing-advice"]);
		p.record({ ...result(other, "failed"), usage: clean.usage }, 10);
		check("Use research: list files", ["failure-nudge"]);
		p.record({ ...clean, usage: { ...clean.usage, peakPromptTokens: 32000 } }, 20);
		check(task, ["routing-advice", "failure-nudge", "context-nudge"]);
		for (let i = 0; i < 9; i++) p.record(clean, 1);
		check(task, ["routing-advice", "context-nudge"]);
		p.record(clean, 1);
		check(task, ["routing-advice"]);
		p.record(result(), 1);
		check(task, ["routing-advice", "context-nudge"]);
		await p.run("adaptive off");
		expect(p.guidance(task)).toBe("");
		expect(observe).not.toHaveBeenCalled();
	});

	it("only switches with comparable routine evidence and a reliable latency advantage", async () => {
		const p = fixture(cwd);
		const choose = (prompt = task) => p.select(spec, prompt, [other], baseline);
		p.train(other, 4);
		expect(choose()).toBe(baseline);
		await p.run("adaptive on");
		p.record({ ...result(other), harnessId: "unrelated" }, 5);
		p.record({ ...result(other), task: "Debug a race" }, 5);
		p.record({ ...result(other), attempts: 2 }, 5);
		expect(choose()).toBe(baseline);
		p.train(other, 1);
		expect(choose()).toBe(other);
		expect(choose("Explain an authentication migration")).toBe(baseline);
		expect(p.select({ ...spec, tier: "deep" }, task, [other], baseline)).toBe(baseline);
		await p.run("adaptive off");
		expect(choose()).toBe(baseline);
		await p.run("adaptive on");
		p.record(result(other, "failed"), 1);
		expect(choose()).toBe(baseline);
	});

	it("excludes sensitive, complex, uncertain and routed lookups from shortcuts and promotion evidence", async () => {
		const p = fixture(cwd);
		await p.run("adaptive on");
		const excluded = [
			"Where are credentials stored?",
			"List passwords",
			"Find secrets",
			"Show sensitive data",
			"Explain payments",
			"Describe billing",
			"Describe the privacy policy",
			"Show the schemas",
			"List public APIs",
			"Find the API_KEY setting",
			"Show private keys",
			"Show signingKey",
			"List access tokens",
			"Read refreshToken",
			"Show GITHUB_TOKEN",
			"List environment variables",
			"Read .env.local",
			"Show process env",
			"Find stale files to delete",
			"Show how to overwrite files",
			"Explain how to rotate logs",
			"Find stale files, delete them",
			"List files, explain each",
			"List files. Explain each.",
			"Where is checkout? Show callers",
			"Find checkout: list callers",
			"Show files & list callers",
			"List files\nShow callers",
			"List files also show callers",
			"Read the persistent data",
			"Explain the complexity of sorting",
			"List the dependencies across services",
			"Find multi-file dependencies",
			"Find the unknown cause",
			"Explain checkout via coding",
			"List files using research",
			"Show files @reviewer",
		];
		const choose = (prompt: string) => p.select(spec, prompt, [other], baseline);
		p.train(other, 4);
		p.record(result(), 100);
		for (const prompt of excluded) {
			expect(p.guidance(prompt), prompt).not.toContain("direct");
			p.record({ ...result(other), task: prompt }, 50);
			expect(choose(task), prompt).toBe(baseline);
		}
		p.record(result(other), 50);
		expect(choose(task)).toBe(other);
		for (const prompt of excluded) expect(choose(prompt), prompt).toBe(baseline);
	});

	it("counts request replacements in totals but not profiles or latency evidence", async () => {
		const p = fixture(cwd);
		await p.run("adaptive on");
		p.train(other, 4);
		p.record(result(), 100);
		p.record({ ...result(other), attempts: 1, mixedModels: true }, 5);
		const report = await p.run();
		expect(report).toContain("100 tokens | cost $0.100000");
		expect(report).toContain("offline/two-flash: 4/4 completed");
		expect(p.select(spec, task, [other], baseline)).toBe(baseline);
	});

	it("promotes only unbudgeted fast runs with compatible requested thinking and no explicit route", async () => {
		for (const name of ["LYRA_DISABLE_FAST_FALLBACK", "LYRA_MODEL_FAST", "LYRA_FAST_THINKING", "LYRA_PIN_THINKING"])
			vi.stubEnv(name, undefined);
		const p = fixture(cwd);
		await p.run("adaptive on");
		p.train();
		const modelRuntime = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const primary = { ...baseline, reasoning: true, thinkingLevelMap: { max: "max" } };
		const candidate = { ...other, reasoning: true, thinkingLevelMap: { low: null } };
		modelRuntime.registerProvider(primary.provider, {
			api: primary.api,
			baseUrl: primary.baseUrl,
			apiKey: "fake",
			models: [primary, candidate],
			streamSimple(model) {
				const stream = createAssistantMessageEventStream();
				const message = { ...fauxAssistantMessage("done"), provider: model.provider, model: model.id };
				stream.push({ type: "done", reason: "stop", message });
				return stream;
			},
		});
		const routing = {
			policy: { enabled: true, allowPaid: true, allowCrossProvider: false, models: ["offline/two-flash"] },
			health: new ProviderHealthTracker(),
			remaining: () => ({}),
			notify: () => {},
		};
		async function check(
			expected: string,
			overrides: Partial<SubHarnessSpec> = {},
			options: RunSubHarnessOptions = {},
		) {
			const run = await runSubHarness({ ...spec, ...overrides }, task, {
				cwd,
				agentDir: cwd,
				modelRuntime,
				performance: p,
				defaultModel: primary,
				defaultThinkingLevel: "medium",
				routing,
				...options,
			});
			expect(run).toMatchObject({ kind: "completed", model: `offline/${expected}` });
		}
		await check(other.id);
		await check(baseline.id, { tokenBudget: { maxTotalTokens: 5000 } });
		await check(baseline.id, {}, { routing: { ...routing, remaining: () => ({ maxCostUsd: 1 }) } });
		await check(baseline.id, { model: baseline.id });
		await check(baseline.id, {}, { modelTiers: { fast: baseline.id } });
		await check(baseline.id, { thinkingLevel: "low" });
		await check(baseline.id, {}, { defaultThinkingLevel: "max" });
		await check(baseline.id, {}, { defaultThinkingLevel: undefined });
		vi.stubEnv("LYRA_FAST_THINKING", "low");
		await check(baseline.id);
		vi.stubEnv("LYRA_PIN_THINKING", "medium");
		await check(other.id);
		vi.stubEnv("LYRA_PIN_THINKING", "max");
		await check(baseline.id);
	});

	it("vetoes faster alternatives with failures, context pressure or worse tail latency", async () => {
		for (const [run, ms] of [
			[result(other, "failed"), 0],
			[{ ...result(other), usage: { ...result(other).usage, peakPromptTokens: 32000 } }, 10],
			[{ ...result(other), usage: { ...result(other).usage, repeatedReads: 2 } }, 10],
			[result(other), 150],
		] as const) {
			const p = fixture(cwd);
			await p.run("adaptive on");
			p.train();
			expect(p.select({ ...spec, model: baseline.id }, task, [other], baseline)).toBe(baseline);
			expect(p.select(spec, task, [other], baseline)).toBe(other);
			p.record(run, ms);
			expect(p.select(spec, task, [other], baseline)).toBe(baseline);
		}
	});

	it("does not escalate price, cross providers or lose capabilities even with faster results", async () => {
		for (const candidate of [
			{ ...other, provider: "elsewhere" },
			{ ...other, baseUrl: "https://elsewhere.invalid" },
			{ ...other, id: "notmini" },
			{ ...other, cost: { ...other.cost, output: baseline.cost.output + 1 } },
			{
				...other,
				cost: {
					...other.cost,
					tiers: [{ ...other.cost, inputTokensAbove: 1000, output: baseline.cost.output + 1 }],
				},
			},
			{ ...other, contextWindow: baseline.contextWindow - 1 },
		]) {
			const p = fixture(cwd);
			await p.run("adaptive on");
			p.train(candidate);
			expect(p.select(spec, task, [candidate], baseline)).toBe(baseline);
		}
	});
});
