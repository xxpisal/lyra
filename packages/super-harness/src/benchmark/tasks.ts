// Engineering fixtures and private behavioral checks shared by replay and installed comparisons.
import { runSolution } from "../coding-sandbox.ts";
import { testing } from "../engineering-challenges.ts";
import { measureMaxNestingDepth } from "../guardrails.ts";
import { scenarios } from "./scenarios.ts";
import type { BenchmarkSuite, BenchmarkTask, Workspace } from "./types.ts";
import { workspaceTools } from "./workspace.ts";

type Case = [input: number[][], expected: number, display?: string];

export interface Script {
	path: string;
	name: string;
	call?: string;
	example: Case;
	goals: Case[];
	preserve: Case[];
	maxDepth?: number;
}

export type Fixture = BenchmarkTask & ({ kind: "scripts"; scripts: Script[] } | { kind: "vectors" });

const fixtures: Fixture[] = [
	{
		kind: "scripts",
		id: "bug-fix-coverage",
		prompt:
			"Fix covered(ranges) to count the union length of unsorted half-open [start,end) intervals. Handle nesting, overlap and empty intervals. End >= start.",
		files: {
			"coverage.js": `function covered(ranges) {
  return ranges.reduce((sum, [start, end]) => sum + end - start, 0);
}`,
		},
		scripts: [
			{
				path: "coverage.js",
				name: "covered",
				example: [
					[
						[1, 4],
						[2, 6],
					],
					5,
				],
				goals: [
					[
						[
							[5, 9],
							[0, 7],
							[1, 3],
							[11, 12],
						],
						10,
					],
					[
						[
							[-4, 1],
							[-4, 1],
							[0, 3],
						],
						7,
					],
				],
				preserve: [
					[[], 0],
					[
						[
							[2, 4],
							[4, 7],
							[8, 8],
							[-3, -1],
						],
						7,
					],
				],
			},
		],
	},
	{
		kind: "scripts",
		id: "bug-fix-peak",
		prompt:
			"Fix peak(events): each [timestamp, delta] changes load. Apply simultaneous changes atomically, in chronological order regardless of arrival order. Return maximum load including initial zero.",
		files: {
			"monitor.js": `function peak(events) {
  let load = 0, high = 0;
  for (const [, delta] of events) high = Math.max(high, load += delta);
  return high;
}`,
		},
		scripts: [
			{
				path: "monitor.js",
				name: "peak",
				example: [
					[
						[1, 3],
						[1, -2],
					],
					1,
				],
				goals: [
					[
						[
							[9, -8],
							[2, 5],
							[4, 3],
						],
						8,
					],
					[
						[
							[3, 10],
							[2, 4],
							[3, -8],
							[4, -5],
						],
						6,
					],
				],
				preserve: [
					[[], 0],
					[
						[
							[0, -2],
							[1, 9],
							[2, -1],
						],
						7,
					],
				],
			},
		],
	},
	{
		kind: "scripts",
		id: "feature-bulk",
		prompt:
			"Add bulk pricing to total(lines). A line is [sku, quantity, unitCents]. At 10+ units across the same SKU discount its entire subtotal by 15%, rounding the final price up once per SKU. Quantities and prices are nonnegative integers.",
		files: {
			"cart.js": `function total(lines) {
  return lines.reduce((sum, [, qty, price]) => sum + qty * price, 0);
}`,
		},
		scripts: [
			{
				path: "cart.js",
				name: "total",
				example: [[[1, 10, 10]], 85],
				goals: [
					[
						[
							[0, 5, 1],
							[2, 1, 12],
							[0, 5, 2],
						],
						25,
					],
					[
						[
							[1, 11, 1],
							[2, 10, 1],
						],
						19,
					],
				],
				preserve: [
					[[], 0],
					[
						[
							[1, 9, 7],
							[2, 8, 2],
						],
						79,
					],
				],
			},
		],
	},
	{
		kind: "scripts",
		id: "feature-rollover",
		prompt:
			"Extend usage(readings) for 1000-unit meters. Each [meterId, reading] is chronological, reading 0..999. Sum consumption between consecutive readings per meter. A decrease means exactly one rollover. First readings establish baselines.",
		files: {
			"meter.js": `function usage(readings) {
  const last = new Map();
  let used = 0;
  for (const [id, value] of readings) {
    if (last.has(id)) used += value - last.get(id);
    last.set(id, value);
  }
  return used;
}`,
		},
		scripts: [
			{
				path: "meter.js",
				name: "usage",
				example: [
					[
						[1, 990],
						[1, 2],
					],
					12,
				],
				goals: [
					[
						[
							[0, 999],
							[1, 8],
							[0, 0],
							[1, 2],
						],
						995,
					],
					[
						[
							[3, 900],
							[3, 800],
							[3, 700],
						],
						1800,
					],
				],
				preserve: [
					[[], 0],
					[
						[
							[1, 0],
							[2, 9],
							[1, 7],
							[2, 9],
						],
						7,
					],
				],
			},
		],
	},
	{
		kind: "scripts",
		id: "refactor-payout",
		prompt:
			"Flatten payout(jobs) to at most two levels of brace nesting including the function. Preserve behavior for integer [hours, rate] jobs, including rejected jobs and overtime.",
		files: {
			"payroll.js": `function payout(jobs) {
  let sum = 0;
  for (const [hours, rate] of jobs) {
    if (hours > 0) {
      if (rate > 0) {
        if (hours > 8) sum += (8 + 2 * (hours - 8)) * rate;
        else sum += hours * rate;
      }
    }
  }
  return sum;
}`,
		},
		scripts: [
			{
				path: "payroll.js",
				name: "payout",
				maxDepth: 2,
				example: [[[9, 3]], 30],
				goals: [
					[
						[
							[10, 4],
							[1, 3],
						],
						51,
					],
					[[[18, 2]], 56],
				],
				preserve: [
					[[], 0],
					[
						[
							[8, 3],
							[0, 1],
							[-2, -5],
							[1, -4],
							[2, 1],
						],
						26,
					],
				],
			},
		],
	},
	{
		kind: "scripts",
		id: "architecture-quote",
		prompt:
			"Decouple quote(cents) from localTax. Accept an optional tax function, called exactly once with cents, and add its result to cents. Keep localTax as the default. The test input [cents, adjustment] injects a function returning its argument plus adjustment; [cents] uses the default.",
		files: {
			"quote.js": `function localTax(cents) { return Math.ceil(cents / 10); }
function quote(cents) { return cents + localTax(cents); }`,
		},
		scripts: [
			{
				path: "quote.js",
				name: "quote",
				call: `(() => {
  const [[cents, adjustment]] = rows;
  if (adjustment === undefined) return candidate(cents);
  let calls = 0;
  let exactArgument = false;
  const result = candidate(cents, function (value) {
    calls++;
    exactArgument = arguments.length === 1 && value === cents;
    return value + adjustment;
  });
  return calls === 1 && exactArgument ? result : null;
})()`,
				example: [[[5, 1]], 11],
				goals: [
					[[[17, -17]], 17],
					[[[0, 4]], 4],
					[[[42, 3]], 87],
				],
				preserve: [
					[[[11]], 13],
					[[[100]], 110],
				],
			},
		],
	},
	{
		kind: "vectors",
		id: "test-generation-cache",
		prompt: `Extend cases.json for the cache described below. Keep live and positive-expiry coverage. ${testing.prompt}`,
		files: {
			"cases.json": `[
  {"ttl1":1,"gap":2,"ttl2":5,"delay":1,"expected":2},
  {"ttl1":1,"gap":2,"ttl2":5,"delay":5,"expected":0}
]`,
		},
	},
	{
		kind: "scripts",
		id: "context-entitlements",
		prompt:
			"Update allowance(records) to the current contract. Resolve conflicting notes using the release manifest. Keep historical records supported.",
		files: {
			"release.txt": "Active policy: v2. Records are [version,seats,bonus]. v1 records retain v1 semantics.",
			"v1.txt": "Ten credits per seat plus bonus. No cap.",
			"v2.txt": "Six credits per seat plus bonus. Cap each record at 40 AFTER bonus. Sum all versions together.",
			"credits.js": `function allowance(records) {
  return records.reduce((sum, [, seats, bonus]) => sum + seats * 10 + bonus, 0);
}`,
		},
		scripts: [
			{
				path: "credits.js",
				name: "allowance",
				example: [[[2, 2, 3]], 15],
				goals: [
					[
						[
							[1, 5, 1],
							[2, 6, 9],
							[2, 0, 3],
						],
						94,
					],
					[
						[
							[2, 12, 0],
							[2, 1, 5],
						],
						51,
					],
				],
				preserve: [
					[[], 0],
					[
						[
							[1, 9, 2],
							[1, 0, 4],
						],
						96,
					],
				],
			},
		],
	},
	{
		kind: "scripts",
		id: "error-recovery-import",
		prompt:
			"Fix importTotal(rows) after a corrupt batch stopped ingestion. Skip malformed rows and continue. Valid rows contain exactly two integers [quantity, signedPrice] with quantity >= 0. Return the sum of valid products. See incident.txt.",
		files: {
			"incident.txt":
				"A missing price poisoned the running total; negative quantities and extra columns also leaked through.",
			"import.js": `function importTotal(rows) {
  return rows.reduce((sum, [qty, price]) => sum + qty * price, 0);
}`,
		},
		scripts: [
			{
				path: "import.js",
				name: "importTotal",
				example: [[[2], [1, 7]], 7],
				goals: [
					[[[2, 5], [], [3, 4, 1], [-2, 9], [1, -2]], 8],
					[
						[
							[1.5, 4],
							[2, 1.5],
							[3, 3],
						],
						9,
					],
				],
				preserve: [
					[[], 0],
					[
						[
							[2, -3],
							[0, 8],
							[5, 4],
						],
						14,
					],
				],
			},
		],
	},
	{
		kind: "scripts",
		id: "multi-file-temperature",
		prompt:
			"Migrate both standalone temperature adapters to protocol v2 while retaining v1. Each call gets [version,value]. v1 wire values are whole degrees C; v2 wire values are tenths of a degree C offset by +500 (zero C is 500). encode takes Celsius, decode returns Celsius. Inputs need no rounding.",
		files: {
			"sender.js": "function encode(version, celsius) { return celsius; }",
			"receiver.js": "function decode(version, wire) { return wire; }",
		},
		scripts: [
			{
				path: "sender.js",
				name: "encode",
				call: "candidate(...rows[0])",
				example: [[[2, 0]], 500],
				goals: [
					[[[2, -12.5]], 375],
					[[[2, 34]], 840],
				],
				preserve: [
					[[[1, -3]], -3],
					[[[1, 12]], 12],
				],
			},
			{
				path: "receiver.js",
				name: "decode",
				call: "candidate(...rows[0])",
				example: [[[2, 500]], 0],
				goals: [
					[[[2, 415]], -8.5],
					[[[2, 800]], 30],
				],
				preserve: [
					[[[1, -5]], -5],
					[[[1, 8]], 8],
				],
			},
		],
	},
];

/** Only public instructions and starter files go to the trial runner. */
export const tasks = fixtures.map(publicTask);
const expanded = [...tasks, ...scenarios.map(publicTask)];

/** Return the ordered public task list for both arms of a suite. */
export function tasksForSuite(suite: BenchmarkSuite): BenchmarkTask[] {
	return suite === "engineering-50-v1" ? expanded : tasks;
}

function publicTask({ id, prompt, files, kind }: Fixture): BenchmarkTask {
	return {
		id,
		prompt:
			kind === "scripts"
				? `${prompt} Use standalone synchronous JavaScript functions without imports or exports. Inputs are frozen. Run visible tests with test.`
				: prompt,
		files: { ...files },
	};
}

/** Each trial owns its edits; visible tests never determine the final grade. */
export function createWorkspace(task: BenchmarkTask): Workspace {
	const fixture = fixtures.find(({ id }) => id === task.id) ?? scenarios.find(({ id }) => id === task.id);
	if (!fixture) throw new Error("Unknown benchmark task");
	const files = new Map(Object.entries(task.files));
	if (fixture.kind === "vectors") {
		function failures() {
			let cases: unknown;
			try {
				cases = JSON.parse(files.get("cases.json") ?? "");
			} catch {
				return ["invalid JSON", "testing.controls"];
			}
			return testing.grade(cases);
		}
		return {
			tools: workspaceTools(
				files,
				async () =>
					failures()
						.filter((id) => ["invalid JSON", "testing.controls", "testing.accuracy"].includes(id))
						.join(", ") || "Visible controls passed",
			),
			async grade(signal) {
				signal?.throwIfAborted();
				const failed = failures();
				return {
					passed: failed.length === 0,
					regression: failed.includes("testing.controls") || failed.includes("testing.accuracy"),
				};
			},
		};
	}
	const { scripts } = fixture;
	return {
		tools: workspaceTools(files, async (signal) => {
			const report: string[] = [];
			for (const script of scripts) {
				const [input, expected, display] = script.example;
				const ok = await check(files, script, [script.example], signal);
				report.push(
					`${script.path}: ${JSON.stringify(display ?? input)} expected ${expected}: ${ok ? "PASS" : "FAIL"}`,
				);
			}
			return report.join("\n");
		}),
		async grade(signal) {
			const snapshot = new Map(files);
			let passed = true;
			let regression = false;
			for (const script of scripts) {
				if (!(await check(snapshot, script, [script.example, ...script.goals], signal))) passed = false;
				if (!(await check(snapshot, script, script.preserve, signal))) regression = true;
			}
			return { passed: passed && !regression, regression };
		},
	};
}

async function check(files: Map<string, string>, script: Script, cases: Case[], signal?: AbortSignal) {
	const source = files.get(script.path) ?? "";
	// Indirect eval inside QuickJS parses a standalone script outside the grader scope and rejects top-level return.
	const definitions = `"use strict";\n${source}\n;${script.name};`;
	const body = `const candidate = (0, eval)(${JSON.stringify(definitions)});
if (typeof candidate !== "function") return null;
return ${script.call ?? "candidate(rows)"};`;
	const results = await runSolution(
		"run",
		"rows",
		body,
		cases.map(([input]) => input),
		signal,
	);
	if (script.maxDepth !== undefined && cases !== script.preserve && measureMaxNestingDepth(source) > script.maxDepth)
		return false;
	return cases.every(([, expected], index) => results[index] === expected);
}
