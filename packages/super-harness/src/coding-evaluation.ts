import { arr, compile, int, obj, str } from "@earendil-works/pi-schema";
import { runSolution } from "./coding-sandbox.ts";
import { architecture, testing } from "./engineering-challenges.ts";
import { evaluateQualityGate } from "./guardrails.ts";
import { debugging, refactoring } from "./implementation-challenges.ts";
import { CODING_SUB_HARNESS } from "./presets.ts";

export const CODING_SUITE = "coding-v2";

const algorithmPrompt = `"algorithm": Provide an object with the body of a synchronous JavaScript function coveredLength(intervals) and 1 to 8 regression tests. Example shape (placeholder body):
{"body":"return 0;","tests":[{"intervals":[[1,3]],"expected":2}]}
Return the numeric total length of the union of unsorted, possibly overlapping half-open intervals [start,end), with integer -100 <= start <= end <= 100. Empty input has length zero. Do not mutate the input or its pairs. Write clear, shallow code without a function wrapper (max 4096 characters). Include an overlap test that catches double counting. Use at most 32 intervals per test.`;

const cases = [
	{ id: "correctness.empty", fix: "Return zero for empty input.", intervals: [] },
	{
		id: "correctness.unsorted",
		fix: "Handle unsorted, disjoint ranges and gaps.",
		intervals: [
			[8, 11],
			[1, 4],
			[6, 6],
		],
	},
	{
		id: "correctness.overlap",
		fix: "Merge chains of overlapping ranges.",
		intervals: [
			[6, 10],
			[1, 5],
			[4, 7],
		],
	},
	{
		id: "correctness.nested",
		fix: "Keep the farthest end across nested and duplicate ranges.",
		intervals: Array.from({ length: 8 }, (_, i) => {
			const start = 12 * i;
			return [
				[start, start + 8],
				[start + 1, start + 2],
				[start, start + 8],
				[start + 7, start + 11],
			];
		}).flat(),
	},
	{
		id: "correctness.negative",
		fix: "Handle negative endpoints and touching ranges.",
		intervals: [
			[0, 100],
			[-100, -4],
			[-4, 0],
		],
	},
];

const submitted = {
	id: "correctness.submitted",
	fix: "Run the solution on your own test inputs and check their union lengths.",
};
const structure = {
	id: "maintainability.structure",
	fix: "Return a number from runnable code, flatten nesting and avoid timer workarounds.",
};
const accuracy = { id: "verification.accuracy", fix: "Provide tests with correct expected union lengths." };
const coverage = { id: "verification.coverage", fix: "Include a correct test that catches double counting." };

const algorithmChecks = [...cases.map(({ id, fix }) => ({ id, fix })), submitted, structure, accuracy, coverage];

const pair = arr(int({ minimum: -100, maximum: 100 }), { minItems: 2, maxItems: 2 });
const answer = compile(
	obj({
		body: str({ minLength: 1, maxLength: 4096 }),
		tests: arr(obj({ intervals: arr(pair, { maxItems: 32 }), expected: int() }), { maxItems: 8 }),
	}),
);

type CodingTask = {
	key: string;
	label: string;
	prompt: string;
	checks: readonly { id: string; fix: string }[];
	grade(value: unknown, signal?: AbortSignal): string[] | Promise<string[]>;
};

export const CODING_TASKS: readonly CodingTask[] = [
	{ key: "algorithm", label: "Algorithm", prompt: algorithmPrompt, checks: algorithmChecks, grade: gradeAlgorithm },
	debugging,
	refactoring,
	architecture,
	testing,
];

const maxAnswerChars = 16_384;
export const CODING_PROMPT = `Solve five independent tasks. Tools are not available. Return one JSON object (an optional JSON code fence is accepted). Keep the full response within ${maxAnswerChars} characters including whitespace. Only these keys are graded: ${CODING_TASKS.map(({ key }) => `"${key}"`).join(", ")}. Each section below describes the value for its key.

${CODING_TASKS.map(({ prompt }) => prompt).join("\n\n")}`;

export const CODING_CHECKS: readonly { id: string; fix: string }[] = CODING_TASKS.flatMap(({ checks }) => checks);

/** Grade each section independently. Cancellation and infrastructure failures invalidate the whole run. */
export async function gradeCodingAnswer(text: string, signal?: AbortSignal): Promise<string[]> {
	signal?.throwIfAborted();
	const sections = parseAnswer(text);
	if (!sections) return CODING_CHECKS.map(({ id }) => id);
	const failed: string[] = [];
	for (const task of CODING_TASKS) {
		if (!Object.hasOwn(sections, task.key)) failed.push(...task.checks.map(({ id }) => id));
		else failed.push(...(await task.grade(sections[task.key], signal)));
		signal?.throwIfAborted();
	}
	return failed;
}

function parseAnswer(text: string): Record<string, unknown> | undefined {
	if (text.length > maxAnswerChars) return;
	const trimmed = text.trim();
	const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```$/i.exec(trimmed);
	let value: unknown;
	try {
		value = JSON.parse(fence?.[1] ?? trimmed);
	} catch {
		return;
	}
	if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

// Integer endpoints let the host count unit segments without mirroring a merge algorithm.
function unionLength(intervals: number[][]): number {
	const covered = new Set<number>();
	for (const [start, end] of intervals) {
		for (let i = start; i < end; i++) covered.add(i);
	}
	return covered.size;
}

async function gradeAlgorithm(value: unknown, signal?: AbortSignal): Promise<string[]> {
	if (
		!answer.check(value) ||
		!value.body.trim() ||
		value.tests.some(({ intervals }) => intervals.some(([start, end]) => start > end))
	) {
		return algorithmChecks.map(({ id }) => id);
	}
	const { body, tests } = value;
	const inputs = [...cases, ...tests].map(({ intervals }) => intervals);
	const results = await runSolution("coveredLength", "intervals", body, inputs, signal);
	const expectedLengths = inputs.map(unionLength);
	const failed = cases.filter((_, i) => results[i] !== expectedLengths[i]).map(({ id }) => id);
	if (!tests.length || tests.some((_, i) => results[cases.length + i] !== expectedLengths[cases.length + i])) {
		failed.push(submitted.id);
	}
	const content = `function coveredLength(intervals) {\n${body}\n}`;
	if (
		results.every((result) => result === null) ||
		evaluateQualityGate(CODING_SUB_HARNESS.qualityGate, "write", { path: "coveredLength.js", content })
	) {
		failed.push(structure.id);
	}
	let accurate = tests.length > 0;
	let catchesOverlap = false;
	for (const [i, { intervals, expected }] of tests.entries()) {
		if (expected !== expectedLengths[cases.length + i]) accurate = false;
		else if (expected !== intervals.reduce((sum, [a, b]) => sum + b - a, 0)) catchesOverlap = true;
	}
	if (!accurate) failed.push(accuracy.id);
	if (!catchesOverlap) failed.push(coverage.id);
	return failed;
}
