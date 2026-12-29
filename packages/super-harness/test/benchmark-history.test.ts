// Paired benchmark persistence and comparisons use the same complete suite fixtures.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadHistory, saveRun } from "../src/benchmark/history.ts";
import { formatHistory, formatReport } from "../src/benchmark/report.ts";
import { tasks, tasksForSuite } from "../src/benchmark/tasks.ts";
import type { BenchmarkRun, Trial } from "../src/benchmark/types.ts";

function fixture(index = 0, suite: BenchmarkRun["suite"] = "engineering-v1"): BenchmarkRun {
	const trials: Trial[] = [];
	for (const { id } of tasksForSuite(suite)) {
		for (const arm of ["pi", "lyra"] as const) {
			trials.push({
				arm,
				task: id,
				status: "passed",
				regression: false,
				tokens: 10,
				requests: 1,
				delegations: 0,
				cost: 0.01,
				elapsedMs: 100,
			});
		}
	}
	return {
		suite,
		model: "test/org/model:free",
		thinking: "low",
		date: new Date(index).toISOString(),
		trials,
	};
}

describe("benchmark history", () => {
	let cwd: string;
	let dir: string;
	let path: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "pi-benchmarks-"));
		dir = join(cwd, ".pi");
		path = join(dir, "benchmarks.json");
	});
	afterEach(() => rmSync(cwd, { recursive: true, force: true }));

	it("stores only metadata and metrics even when runtime objects contain prompts and outputs", () => {
		expect(loadHistory(cwd)).toEqual([]);
		expect(existsSync(dir)).toBe(false);
		const run = fixture();
		const input = { ...run, prompt: "secret", trials: run.trials.map((trial) => ({ ...trial, output: "secret" })) };
		saveRun(cwd, input);
		expect(loadHistory(cwd)).toEqual([run]);
		expect(readFileSync(path, "utf8")).not.toContain("secret");
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	it("keeps the last 30 complete runs in insertion order", () => {
		const runs = Array.from({ length: 32 }, (_, i) => fixture(32 - i));
		for (const run of runs) saveRun(cwd, run);
		expect(loadHistory(cwd)).toEqual(runs.slice(-30));
	});

	it("bounds suites independently and rejects cross-suite and incomplete data", () => {
		const suite = "engineering-50-v1";
		const runs = Array.from({ length: 31 }, (_, i) => fixture(i, suite));
		const small = fixture();
		saveRun(cwd, small);
		for (const run of runs) saveRun(cwd, run);
		expect(loadHistory(cwd, suite)).toEqual(runs.slice(-30));
		expect(loadHistory(cwd)).toEqual([small]);
		expect(() => saveRun(cwd, { ...small, suite })).toThrow(/Invalid benchmark/);
		const bad = fixture(32, suite);
		bad.trials[99].task = bad.trials[1].task;
		expect(() => saveRun(cwd, bad)).toThrow(/Invalid benchmark task pair/);
		expect(loadHistory(cwd, suite)).toEqual(runs.slice(-30));
		writeFileSync(join(dir, "benchmarks-50.json"), readFileSync(path));
		expect(() => loadHistory(cwd, suite)).toThrow(/Invalid benchmark/);
		expect(loadHistory(cwd)).toEqual([small]);
	});

	it.each([
		{ model: "secret\x1b[0m" },
		{ thinking: "secret\n" },
		{ date: "2026-02-30T00:00:00Z" },
		{ trials: fixture().trials.slice(1) },
		...[
			{ task: "secret" },
			{ task: tasks[1].id },
			{ arm: "lyra" as const },
			{ cost: -1 },
			{ elapsedMs: -1 },
			{ tokens: 1.2 },
			{ requests: -1 },
			{ delegations: -1 },
		].map((fields) => {
			const { trials } = fixture();
			Object.assign(trials[0], fields);
			return { trials };
		}),
	])("rejects invalid metadata, pair IDs or metrics on both boundaries %#", (fields) => {
		const run = fixture();
		saveRun(cwd, run);
		const invalid = { ...run, ...fields };
		expect(() => saveRun(cwd, invalid)).toThrow(/^Invalid benchmark/);
		expect(loadHistory(cwd)).toEqual([run]);
		writeFileSync(path, JSON.stringify({ runs: [invalid] }));
		expect(() => loadHistory(cwd)).toThrow(/^Invalid benchmark/);
	});

	it.each([
		"secret {",
		" ".repeat(256 * 1024),
		JSON.stringify({ runs: [{ ...fixture(), prompt: "secret" }] }),
		JSON.stringify({
			runs: [{ ...fixture(), trials: fixture().trials.map((trial) => ({ ...trial, prompt: "secret" })) }],
		}),
		JSON.stringify({ runs: Array.from({ length: 31 }, (_, i) => fixture(i)) }),
	])("does not disclose or replace malformed project data %#", (data) => {
		mkdirSync(dir);
		writeFileSync(path, data);
		expect(() => loadHistory(cwd)).toThrow(/^(?!.*secret).*benchmark/i);
		expect(() => saveRun(cwd, fixture())).toThrow(/^(?!.*secret).*benchmark/i);
		expect(readFileSync(path, "utf8")).toBe(data);
		expect(existsSync(`${path}.lock`)).toBe(false);
	});

	it.each(["directory", "file"])("refuses a symlinked %s", (kind) => {
		const target = join(cwd, "target");
		mkdirSync(target);
		const file = join(target, "benchmarks.json");
		writeFileSync(file, '{"runs":[]}');
		if (kind === "directory") symlinkSync(target, dir, "junction");
		else {
			mkdirSync(dir);
			symlinkSync(file, path);
		}
		expect(() => loadHistory(cwd)).toThrow(/symlink/);
		expect(() => saveRun(cwd, fixture())).toThrow(/symlink/);
		expect(readFileSync(file, "utf8")).toBe('{"runs":[]}');
	});

	it("respects an existing writer's lock", () => {
		saveRun(cwd, fixture());
		writeFileSync(`${path}.lock`, "pending");
		expect(() => saveRun(cwd, fixture(1))).toThrow(/busy.*retry/);
		expect(readFileSync(`${path}.lock`, "utf8")).toBe("pending");
		expect(loadHistory(cwd)).toEqual([fixture()]);
	});
});

describe("benchmark reports", () => {
	it("pairs shuffled trials by task and counts all measured work including limits and errors", () => {
		const run = fixture();
		run.trials[0].status = "error";
		Object.assign(run.trials[3], {
			status: "limit",
			tokens: 42,
			requests: 3,
			delegations: 1,
			cost: 0.015,
			elapsedMs: 120,
		});
		run.trials[5].status = "failed";
		run.trials[5].regression = true;
		run.trials.reverse();
		const text = formatReport(run, [run]);
		expect(text).toContain(`${tasks[0].id} | error | passed`);
		expect(text).toContain(`${tasks[1].id} | passed | limit`);
		expect(text).toContain(`${tasks[2].id} | passed | failed (regression)`);
		expect(text).toContain("Passed only by Pi: 2; only by Lyra: 1");
		expect(text).toContain(
			"Lyra minus Pi: -1 passed, +1 regressions, +32 tokens, +2 requests, +1 delegations, cost +0.005 USD, duration +20 ms",
		);
		expect(text).toContain("No comparable prior run");
		expect(text).toContain("advisory only");
		expect(text).toContain("reserve budget");
		expect(text).toContain("add a test");
		expect(text).not.toMatch(/intervention/i);
	});

	it("uses the prior matching model and thinking, not the reloaded latest run or another arm", () => {
		const before = fixture();
		before.trials[1].status = "failed";
		before.trials[2].status = "failed";
		const latest = fixture(3);
		latest.trials[1].status = "failed";
		latest.trials[3].status = "failed";
		latest.trials[5].status = "failed";
		const history = [
			before,
			{ ...fixture(1), thinking: "high" },
			{ ...fixture(2), model: "other" },
			structuredClone(latest),
		];
		const text = formatReport(latest, history);
		expect(text).toContain(`Change since ${before.date}`);
		expect(text).toContain("Pi: +1 passed");
		expect(text).toContain("Lyra: -2 passed");
		expect(text).toContain(`Recurring failures: Lyra ${tasks[0].id}.`);
		expect(formatHistory(history)).toContain(text);
	});

	it("uses suite-specific denominators and never compares across suites", () => {
		const first = fixture(0, "engineering-50-v1");
		const next = fixture(1, "engineering-50-v1");
		next.trials[99].status = "failed";
		const report = formatHistory([first, next]);
		expect(report).toContain("Pi 50/50 vs Lyra 50/50 passed");
		expect(report).toContain("Lyra: 49/50 passed");
		expect(report).toContain(`${next.trials[99].task} | passed | failed`);
		expect(formatReport(next, [fixture(), next])).toContain("No comparable prior run.");
	});

	it("resets recurring failures on recovery and avoids advice without evidence", () => {
		const miss = fixture();
		miss.trials[0].status = "failed";
		const clean = fixture(1);
		expect(formatReport(miss, [miss, clean, miss])).toContain("Recurring failures: none");
		expect(formatHistory([miss, clean])).not.toContain("Suggested improvements");
		expect(formatHistory([])).toContain("No benchmark runs");
	});
});
