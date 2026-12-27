import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { describe, expect, it, vi } from "vitest";
import {
	CODING_CHECKS,
	CODING_PROMPT,
	CODING_SUITE,
	CODING_TASKS,
	gradeCodingAnswer,
} from "../src/coding-evaluation.ts";
import { runSolution } from "../src/coding-sandbox.ts";

const solution = `
let end = -Infinity, total = 0;
for (const [a, b] of [...intervals].sort((x, y) => x[0] - y[0])) {
	total += Math.max(0, b - Math.max(a, end));
	end = Math.max(end, b);
}
return total;`;
const overlap = {
	intervals: [
		[-1, 2],
		[0, 4],
	],
	expected: 5,
};
const goodAnswer = {
	algorithm: { body: solution, tests: [overlap] },
	debugging: `const seen = new Set(); let total = 0;
for (const [id, delta] of transactions) {
	if (seen.has(id)) continue;
	seen.add(id);
	total += delta;
}
return total;`,
	refactoring: `let total = 0;
for (const [subtotal, express] of orders) {
	if (subtotal <= 0) continue;
	total += (subtotal < 50 ? 5 : 0) + 7 * express;
}
return total;`,
	architecture: [
		["checkout", "port"],
		["adapter", "port"],
		["adapter", "sdk"],
		["root", "checkout"],
		["root", "adapter"],
	],
	testing: [
		{ ttl1: 5, gap: 1, ttl2: 0, delay: 0, expected: 0 },
		{ ttl1: 1, gap: 1, ttl2: 3, delay: 3, expected: 0 },
		{ ttl1: 1, gap: 1, ttl2: 3, delay: 2, expected: 2 },
	],
};
const ids = CODING_CHECKS.map(({ id }) => id);
const algorithmIds = CODING_TASKS[0].checks.map(({ id }) => id);
const omitted = ids.slice(algorithmIds.length);
const correctness = algorithmIds.filter((id) => id.startsWith("correctness."));

function reply(body = solution, tests = [overlap]): string {
	return JSON.stringify({ algorithm: { body, tests } });
}

describe("gradeCodingAnswer", () => {
	it("requests five independent sections and reports unique checks in task order", () => {
		expect(CODING_SUITE).toBe("coding-v2");
		expect(CODING_TASKS.map(({ key }) => key)).toEqual([
			"algorithm",
			"debugging",
			"refactoring",
			"architecture",
			"testing",
		]);
		expect(CODING_CHECKS).toEqual(CODING_TASKS.flatMap(({ checks }) => checks));
		expect(new Set(ids).size).toBe(ids.length);
		expect(CODING_PROMPT).toContain("Tools are not available");
		for (const { key, prompt, checks } of CODING_TASKS) {
			expect(checks.length).toBeGreaterThan(0);
			expect(CODING_PROMPT).toContain(`"${key}":`);
			expect(CODING_PROMPT).toContain(prompt);
		}
	});

	it("scores a valid section even when others are invalid or omitted", async () => {
		const text = JSON.stringify({
			testing: goodAnswer.testing,
			debugging: null,
			algorithm: goodAnswer.algorithm,
			architecture: [],
		});
		expect(await gradeCodingAnswer(text)).toEqual(omitted.filter((id) => !id.startsWith("testing.")));
	});

	it("isolates guest globals and exceptions between named functions", async () => {
		expect(await runSolution("first", "pairs", "globalThis.marker = 1; throw Error();", [[]])).toEqual([null]);
		const body =
			"if (globalThis.marker || globalThis.first) throw Error(); return ranges.length ? second([]) + 1 : 0;";
		expect(await runSolution("second", "ranges", body, [[[1, 2]]])).toEqual([1]);
	});

	it("rejects a sequence of canned answers that ignores the inputs", async () => {
		const body = "globalThis.index ??= 0; return [0, 1, 2][globalThis.index++ % 3];";
		expect(
			await runSolution("count", "pairs", body, [
				[],
				[[0, 1]],
				[
					[0, 1],
					[1, 2],
				],
			]),
		).toEqual([]);
	});

	it("runs a fenced solution in a tool-free worker with frozen inputs", async () => {
		const body = `if (typeof process !== 'undefined' || typeof fetch !== 'undefined' || Object.keys(tools).length ||
			!Object.isFrozen(intervals) || !intervals.every(Object.isFrozen)) throw Error();\n${solution}`;
		const text = JSON.stringify({ ...goodAnswer, algorithm: { body, tests: [overlap] } });
		expect(await gradeCodingAnswer(`\`\`\`json\n${text}\n\`\`\``)).toEqual([]);
	});

	it("continues grading later tasks after a guest throws", async () => {
		const text = JSON.stringify({ ...goodAnswer, debugging: "throw Error('private');" });
		expect(await gradeCodingAnswer(text)).toEqual(ids.filter((id) => id.startsWith("debugging.")));
	});

	it("scores each numeric result independently on the host", async () => {
		expect(await gradeCodingAnswer(reply("return intervals.reduce((n,[a,b]) => n+b-a, 0)"))).toEqual([
			"correctness.overlap",
			"correctness.nested",
			"correctness.submitted",
			...omitted,
		]);
		expect(await gradeCodingAnswer(reply(`if (intervals.length) intervals[0][0]++; ${solution}`))).toEqual([
			...correctness.slice(1),
			...omitted,
		]);
	});

	it.each(["return {pass:true, toJSON(){return 0}}", "throw Error('private')", "return (", "while(true) {}"])(
		"does not credit or expose invalid results, exceptions or timeouts: %s",
		async (body) => {
			expect(await gradeCodingAnswer(reply(body))).toEqual([
				...correctness,
				"maintainability.structure",
				...omitted,
			]);
		},
	);

	it("rejects a solution that passes the fixed cases but fails its own accurate regression test", async () => {
		const body = `if (intervals.length === 2) return 0; ${solution}`;
		expect(await gradeCodingAnswer(reply(body))).toEqual(["correctness.submitted", ...omitted]);
	});

	it("checks structure separately from correctness", async () => {
		expect(await gradeCodingAnswer(reply(`{{{{{{${solution}}}}}}}`))).toEqual([
			"maintainability.structure",
			...omitted,
		]);
	});

	it("requires accurate tests and only credits correct counterexamples to naive summation", async () => {
		const wrong = { ...overlap, expected: 1 };
		expect(await gradeCodingAnswer(reply(solution, [wrong]))).toEqual([
			"verification.accuracy",
			"verification.coverage",
			...omitted,
		]);
		expect(await gradeCodingAnswer(reply(solution, [wrong, overlap]))).toEqual(["verification.accuracy", ...omitted]);
		expect(await gradeCodingAnswer(reply(solution, [{ intervals: [], expected: 0 }]))).toEqual([
			"verification.coverage",
			...omitted,
		]);
	});

	it("rejects malformed, out-of-domain and oversized replies", async () => {
		for (const text of [
			"not json",
			"null",
			"[]",
			"{}",
			JSON.stringify({ body: solution, tests: [overlap] }),
			reply(" "),
			reply("x".repeat(4097)),
			reply().padEnd(17000),
			reply(solution, Array(9).fill(overlap)),
			...[[2, 1], [0, 101], [0.1, 1], [1]].map((pair) => reply(solution, [{ intervals: [pair], expected: 1 }])),
		]) {
			expect(await gradeCodingAnswer(text)).toEqual(ids);
		}
	});

	it("propagates cancellation instead of grading it", async () => {
		const controller = new AbortController();
		const run = gradeCodingAnswer(reply("while(true) {}"), controller.signal);
		controller.abort();
		await expect(run).rejects.toMatchObject({ name: "AbortError" });
	});

	it("sanitizes infrastructure failures and closes the sandbox", async () => {
		const execute = vi.spyOn(CodemodeSandbox.prototype, "execute").mockResolvedValueOnce({
			ok: false,
			error: { kind: "sandbox", message: "private" },
			output: [],
			calls: [],
		});
		const close = vi.spyOn(CodemodeSandbox.prototype, "close");
		try {
			await expect(gradeCodingAnswer(reply())).rejects.toThrow(/^Coding sandbox unavailable$/);
			expect(close).toHaveBeenCalled();
		} finally {
			execute.mockRestore();
			close.mockRestore();
		}
	});
});
