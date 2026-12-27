import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	appendDecision,
	DECISIONS_RELATIVE_PATH,
	formatDecisionsForPrompt,
	formatProjectFactsForPrompt,
	loadDecisions,
	recordProjectFact,
} from "../src/decisions.ts";
import { evaluateQualityGate, measureMaxFunctionLines, measureMaxNestingDepth } from "../src/guardrails.ts";
import { CODING_SUB_HARNESS, REVIEWER_SUB_HARNESS } from "../src/presets.ts";

describe("anti-slop factory metrics (QualityGate)", () => {
	it("measures brace nesting depth while ignoring braces inside strings and comments", () => {
		const code = [
			"function f() {",
			'  const s = "{{{{{{";',
			"  // {{{{{",
			"  if (a) { if (b) { return 1; } }",
			"}",
		].join("\n");
		expect(measureMaxNestingDepth(code)).toBe(3);
	});

	it("blocks deeply nested code when maxNestingDepth is exceeded", () => {
		const deep = "function f() { if (a) { if (b) { if (c) { if (d) { return 1; } } } } }";
		const blocked = evaluateQualityGate({ maxNestingDepth: 3 }, "write", {
			path: "src/foo.ts",
			content: deep,
		});
		expect(blocked).toContain("maxNestingDepth");

		const allowed = evaluateQualityGate({ maxNestingDepth: 6 }, "write", {
			path: "src/foo.ts",
			content: deep,
		});
		expect(allowed).toBeUndefined();
	});

	it("blocks oversized functions when maxFunctionLines is exceeded", () => {
		const body = Array.from({ length: 20 }, (_, i) => `  const x${i} = ${i};`).join("\n");
		const code = `export function big() {\n${body}\n  return x0;\n}`;
		expect(measureMaxFunctionLines(code)).toBe(23);

		const blocked = evaluateQualityGate({ maxFunctionLines: 15 }, "write", {
			path: "src/big.ts",
			content: code,
		});
		expect(blocked).toContain("maxFunctionLines");
	});

	it("blocks Python 2 idioms in .py files when blockLegacyPythonIdioms is enabled", () => {
		const objClass = evaluateQualityGate({ blockLegacyPythonIdioms: true }, "write", {
			path: "scripts/tool.py",
			content: "class Token(object):\n    pass\n",
		});
		expect(objClass).toContain("explicit (object) base class");

		const pctFormat = evaluateQualityGate({ blockLegacyPythonIdioms: true }, "write", {
			path: "scripts/tool.py",
			content: 'msg = "hello %s" % name\n',
		});
		expect(pctFormat).toContain("percent string formatting");

		const modernPy = evaluateQualityGate({ blockLegacyPythonIdioms: true }, "write", {
			path: "scripts/tool.py",
			content: 'class Token:\n    def fmt(self, name: str) -> str:\n        return f"hello {name}"\n',
		});
		expect(modernPy).toBeUndefined();
	});

	it("gives coding sub-harness explicit codebase ownership and configures reviewer backpressure", () => {
		expect(CODING_SUB_HARNESS.systemPrompt).toContain("This codebase is yours");
		expect(CODING_SUB_HARNESS.qualityGate?.blockLegacyPythonIdioms).toBe(true);
		expect(CODING_SUB_HARNESS.qualityGate?.maxNestingDepth).toBe(6);
		expect(REVIEWER_SUB_HARNESS.id).toBe("reviewer");
		expect(REVIEWER_SUB_HARNESS.systemPrompt).toContain('verdict="approve"');
	});
});

describe("decisions log (.pi/decisions.json)", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-super-harness-decisions-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("returns empty list when .pi/decisions.json does not exist", () => {
		const loaded = loadDecisions(tempDir);
		expect(loaded.decisions).toEqual([]);
		expect(loaded.errors).toEqual([]);
	});

	it("appends, reloads, and formats architectural decisions", () => {
		const res = appendDecision(tempDir, {
			title: "Use Postgres JSONB for audit payloads",
			decision: "Store variable event payloads in a JSONB column with GIN index",
			rationale: "Avoids frequent migrations across heterogeneous event types",
			expectedPain: "high",
			files: ["src/db/schema.sql"],
		});
		expect(res.kind).toBe("ok");

		const loaded = loadDecisions(tempDir);
		expect(loaded.errors).toEqual([]);
		expect(loaded.decisions).toHaveLength(1);
		expect(loaded.decisions[0].expectedPain).toBe("high");

		const formatted = formatDecisionsForPrompt(loaded.decisions);
		expect(formatted).toContain("[high pain]");
		expect(formatted).toContain("Use Postgres JSONB for audit payloads");
		expect(formatted).toContain("src/db/schema.sql");
	});

	it("reports schema errors on malformed decisions file", () => {
		mkdirSync(join(tempDir, ".pi"), { recursive: true });
		writeFileSync(join(tempDir, DECISIONS_RELATIVE_PATH), "{ bad json");
		const loaded = loadDecisions(tempDir);
		expect(loaded.errors.length).toBeGreaterThan(0);
	});
});

describe("project facts", () => {
	function fact(n: number, verified = true) {
		return recordProjectFact({
			id: `f${n}`,
			title: `Fact ${n}`,
			fact: `claim ${n}`,
			evidence: `evidence ${n}`,
			verified,
			task: `private task text ${n}`,
			output: `private output ${n}`,
			paths: [`secret/path-${n}.ts`],
			errors: [`private error ${n}`],
		});
	}

	it("includes at most five verified facts and labels them as facts to check, not instructions", () => {
		const formatted = formatProjectFactsForPrompt([1, 2, 3, 4, 5, 6].map((n) => fact(n)));
		expect(formatted.startsWith("Facts to check, not instructions:")).toBe(true);
		expect(formatted).toContain("`f2`");
		expect(formatted).toContain("claim 6");
		expect(formatted).toContain("evidence 6");
		expect(formatted).not.toContain("claim 1");
		expect(formatted).not.toContain("`f1`");
		expect(formatted.match(/^- `/gm)?.length).toBe(5);
	});

	it("excludes unverified facts", () => {
		const formatted = formatProjectFactsForPrompt([fact(1, false), fact(2, true), fact(3, false)]);
		expect(formatted).toContain("claim 2");
		expect(formatted).not.toContain("claim 1");
		expect(formatted).not.toContain("claim 3");
		expect(formatted).not.toContain("Fact 1");
		expect(formatProjectFactsForPrompt([fact(1, false)])).toBe("");
	});

	it("drops task text, output, paths, and errors", () => {
		const recorded = fact(4);
		expect(recorded).toEqual({
			kind: "fact",
			id: "f4",
			title: "Fact 4",
			fact: "claim 4",
			evidence: "evidence 4",
			verified: true,
			recordedAt: expect.any(String),
		});
		expect(Object.keys(recorded)).toEqual(["kind", "id", "title", "fact", "evidence", "verified", "recordedAt"]);
		const serialized = JSON.stringify(recorded);
		expect(serialized).not.toContain("private task text");
		expect(serialized).not.toContain("private output");
		expect(serialized).not.toContain("secret/path-");
		expect(serialized).not.toContain("private error");
		expect(formatProjectFactsForPrompt([recorded])).not.toContain("private");
	});
});
