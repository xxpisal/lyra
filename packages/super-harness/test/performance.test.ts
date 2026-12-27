// Offline tests of the session dashboard and model selection boundaries.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, fauxProvider, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveRun } from "../src/benchmark/history.ts";
import { tasks } from "../src/benchmark/tasks.ts";
import { registerPerformance } from "../src/performance.ts";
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

function fixture(cwd: string) {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const on = vi.fn<(event: string, callback: () => void) => void>();
	const perf = registerPerformance({ registerCommand, on } as unknown as ExtensionAPI);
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
						cost: 0,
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

	it("does not escalate price, cross providers or lose capabilities even with faster results", async () => {
		for (const candidate of [
			{ ...other, provider: "elsewhere" },
			{ ...other, id: "notmini" },
			{ ...other, cost: { ...other.cost, output: baseline.cost.output + 1 } },
			{ ...other, contextWindow: baseline.contextWindow - 1 },
		]) {
			const p = fixture(cwd);
			await p.run("adaptive on");
			p.train(candidate);
			expect(p.select(spec, task, [candidate], baseline)).toBe(baseline);
		}
	});
});
