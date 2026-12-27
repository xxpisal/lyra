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
import { CODING_CHECKS, CODING_SUITE } from "../src/coding-evaluation.ts";
import { EVALUATION_IDS, EVALUATION_SUITE } from "../src/evaluation.ts";
import { loadEvaluations, saveEvaluation } from "../src/evaluation-store.ts";

const run = { suite: EVALUATION_SUITE, timestamp: "2026-01-01T00:00:00.000Z", failed: [EVALUATION_IDS[0]] };

const model = { provider: "test-provider", id: "org/model-1.5:free" };
const coding = { ...run, suite: CODING_SUITE, model, failed: [CODING_CHECKS[0].id] };

describe("project evaluation history", () => {
	let cwd: string;
	let dir: string;
	let file: string;

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "pi-evaluations-"));
		dir = join(cwd, ".pi");
		file = join(dir, "evaluations.json");
	});

	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("reads missing history without creating it and persists only case outcomes and metadata", () => {
		expect(loadEvaluations(cwd)).toEqual([]);
		expect(existsSync(dir)).toBe(false);
		const old = { ...run, suite: "harness-v0", failed: ["retired"] };
		const input = { ...run, prompt: "secret" };
		expect(saveEvaluation(cwd, old)).toEqual([old]);
		expect(saveEvaluation(cwd, input)).toEqual([old, run]);
		expect(loadEvaluations(cwd)).toEqual([old, run]);
		expect(readFileSync(file, "utf8")).not.toContain("secret");
		if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
	});

	it("round-trips mixed suites without persisting extra model fields", () => {
		saveEvaluation(cwd, run);
		const input = { ...coding, model: { ...model, apiKey: "secret" } };
		expect(saveEvaluation(cwd, input)).toEqual([run, coding]);
		expect(loadEvaluations(cwd)).toEqual([run, coding]);
		expect(readFileSync(file, "utf8")).not.toContain("secret");
	});

	it.each([
		{ ...run, model },
		{ ...run, suite: CODING_SUITE, failed: [] },
		{ ...run, failed: coding.failed },
		{ ...coding, failed: run.failed },
		{ ...coding, model: { ...model, provider: "" } },
		{ ...coding, model: { ...model, provider: "x".repeat(129) } },
		{ ...coding, model: { ...model, provider: "secret\n" } },
		{ ...coding, model: { ...model, id: "secret\x1b[0m" } },
		{ ...coding, model: { ...model, id: "x".repeat(257) } },
	])("rejects invalid suite, check or model data on read and write %#", (invalid) => {
		saveEvaluation(cwd, run);
		expect(() => saveEvaluation(cwd, invalid)).toThrow(/^(?!.*secret).*evaluation/i);
		expect(loadEvaluations(cwd)).toEqual([run]);
		writeFileSync(file, JSON.stringify({ runs: [invalid] }));
		expect(() => loadEvaluations(cwd)).toThrow(/^(?!.*secret).*evaluation/i);
	});

	it("keeps only the last 30 runs in insertion order", () => {
		const runs = Array.from({ length: 32 }, (_, i) => ({ ...run, timestamp: new Date(i).toISOString() }));
		for (const [i, entry] of runs.entries()) {
			expect(saveEvaluation(cwd, entry)).toEqual(runs.slice(0, i + 1).slice(-30));
		}
		expect(loadEvaluations(cwd)).toEqual(runs.slice(-30));
	});

	it.each([
		["broken JSON", "secret {"],
		["wrong shape", '{"runs":"secret"}'],
		["unknown fields", JSON.stringify({ runs: [{ ...run, output: "secret" }] })],
		["extra model fields", JSON.stringify({ runs: [{ ...coding, model: { ...model, apiKey: "secret" } }] })],
		["invalid date", JSON.stringify({ runs: [{ ...run, timestamp: "2026-02-30T00:00:00.000Z" }] })],
		["duplicate IDs", JSON.stringify({ runs: [{ ...run, failed: [...run.failed, ...run.failed] }] })],
		["unknown IDs", JSON.stringify({ runs: [{ ...run, failed: ["secret"] }] })],
		["oversized file", `${" ".repeat(256 * 1024)}{"runs":[]}`],
	])("rejects %s without disclosing or replacing the file", (_, data) => {
		mkdirSync(dir);
		writeFileSync(file, data);
		expect(() => loadEvaluations(cwd)).toThrow(/^(?!.*secret).*evaluation/i);
		expect(() => saveEvaluation(cwd, run)).toThrow(/^(?!.*secret).*evaluation/i);
		expect(readFileSync(file, "utf8")).toBe(data);
		expect(existsSync(`${file}.lock`)).toBe(false);
	});

	it("rejects invalid new results without changing the previous history", () => {
		saveEvaluation(cwd, run);
		expect(() => saveEvaluation(cwd, { ...run, failed: ["unknown"] })).toThrow(/case/);
		expect(loadEvaluations(cwd)).toEqual([run]);
	});

	it.each(["directory", "file"])("refuses a symlinked %s on read and write", (kind) => {
		const target = join(cwd, "target");
		mkdirSync(target);
		const history = join(target, "evaluations.json");
		writeFileSync(history, '{"runs":[]}');
		if (kind === "directory") symlinkSync(target, dir, "junction");
		else {
			mkdirSync(dir);
			symlinkSync(history, file);
		}
		expect(() => loadEvaluations(cwd)).toThrow(/symlink/);
		expect(() => saveEvaluation(cwd, run)).toThrow(/symlink/);
		expect(readFileSync(history, "utf8")).toBe('{"runs":[]}');
	});

	it("leaves another writer's lock and committed results alone", () => {
		saveEvaluation(cwd, run);
		writeFileSync(`${file}.lock`, "pending");
		expect(() => saveEvaluation(cwd, run)).toThrow(/busy.*retry.*evaluations.json.lock/);
		expect(readFileSync(`${file}.lock`, "utf8")).toBe("pending");
		expect(loadEvaluations(cwd)).toEqual([run]);
	});
});
