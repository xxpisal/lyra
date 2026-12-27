// Project-local history for paired engineering benchmarks.
import {
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { arr, bool, compile, int, lit, num, obj, str, union } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { tasks } from "./tasks.ts";
import type { BenchmarkRun } from "./types.ts";

const LIMIT = 30;
const MAX_BYTES = 128 * 1024;
const count = int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const trial = obj({
	arm: union([lit("pi"), lit("lyra")]),
	task: str({ maxLength: 128 }),
	status: union([lit("passed"), lit("failed"), lit("limit"), lit("error")]),
	regression: bool(),
	tokens: count,
	cost: num({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
	elapsedMs: count,
	requests: count,
	delegations: count,
});
const runSchema = obj({
	suite: lit("engineering-v1"),
	model: str({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*$", maxLength: 385 }),
	thinking: str({ pattern: "^[a-zA-Z0-9_-]+$", maxLength: 32 }),
	date: str({ format: "date-time", maxLength: 40 }),
	trials: arr(trial, { minItems: tasks.length * 2, maxItems: tasks.length * 2 }),
});
const history = compile(obj({ runs: arr(runSchema, { maxItems: LIMIT }) }), { formats });

class HistoryError extends Error {}

function validate(value: unknown): BenchmarkRun[] {
	if (!history.check(value)) throw new HistoryError("Invalid benchmark history.");
	for (const run of value.runs) {
		// With the exact trial count, consuming each ID at most once also proves completeness.
		const ids = tasks.map(({ id }) => id);
		const remaining = { pi: new Set(ids), lyra: new Set(ids) };
		for (const { arm, task } of run.trials) {
			if (!remaining[arm].delete(task)) throw new HistoryError("Invalid benchmark task pair.");
		}
	}
	return value.runs;
}

function directory(cwd: string): string {
	const dir = join(cwd, ".pi");
	const stat = lstatSync(dir, { throwIfNoEntry: false });
	if (stat && !stat.isDirectory()) throw new HistoryError("Expected a real .pi directory, not a symlink or file.");
	return dir;
}

/** Read complete runs in insertion order without creating project files. */
export function loadHistory(cwd: string): BenchmarkRun[] {
	try {
		const path = join(directory(cwd), "benchmarks.json");
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat) return [];
		if (!stat.isFile())
			throw new HistoryError("Expected a regular benchmarks.json file, not a symlink or directory.");
		if (stat.size > MAX_BYTES) throw new HistoryError("Benchmark history is too large.");
		return validate(JSON.parse(readFileSync(path, "utf8")));
	} catch (error) {
		if (error instanceof HistoryError) throw error;
		throw new HistoryError("Cannot read .pi/benchmarks.json; check permissions and JSON syntax.");
	}
}

/** Append one run atomically, keeping only outcomes and measured usage. */
export function saveRun(cwd: string, run: BenchmarkRun): void {
	try {
		const dir = directory(cwd);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const path = join(dir, "benchmarks.json");
		const lock = `${path}.lock`;
		const fd = openSync(lock, "wx", 0o600);
		try {
			writeHistory(fd, cwd, run);
			renameSync(lock, path);
		} catch (error) {
			unlinkSync(lock);
			throw error;
		}
	} catch (error) {
		if (error instanceof HistoryError) throw error;
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			throw new HistoryError("Benchmark history busy; retry or remove .pi/benchmarks.json.lock if stale.");
		}
		throw new HistoryError("Cannot save .pi/benchmarks.json; check permissions.");
	}
}

function writeHistory(fd: number, cwd: string, { suite, model, thinking, date, trials }: BenchmarkRun): void {
	try {
		const previous = loadHistory(cwd).slice(1 - LIMIT);
		const outcomes = trials.map(
			({ arm, task, status, regression, tokens, cost, elapsedMs, requests, delegations }) => ({
				arm,
				task,
				status,
				regression,
				tokens,
				cost,
				elapsedMs,
				requests,
				delegations,
			}),
		);
		const runs = validate({ runs: [...previous, { suite, model, thinking, date, trials: outcomes }] });
		const data = `${JSON.stringify({ runs })}\n`;
		if (Buffer.byteLength(data) > MAX_BYTES) throw new HistoryError("Benchmark history is too large.");
		writeFileSync(fd, data);
	} finally {
		closeSync(fd);
	}
}
