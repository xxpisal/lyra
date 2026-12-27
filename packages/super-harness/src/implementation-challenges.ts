import { runSolution } from "./coding-sandbox.ts";
import { measureMaxNestingDepth } from "./guardrails.ts";

type Control = [id: string, fix: string, input: [number, number][], expected: number];

function challenge<K extends "debugging" | "refactoring">(
	key: K,
	label: string,
	name: string,
	parameter: string,
	instructions: string,
	original: string,
	controls: Control[],
) {
	const depth = measureMaxNestingDepth(original);
	const nesting = { id: "refactoring.nesting", fix: `Use guard clauses to reduce body brace depth below ${depth}.` };
	const checks: readonly { id: string; fix: string }[] = [
		...controls.map(([id, fix]) => ({ id: `${key}.${id}`, fix })),
		...(key === "refactoring" ? [nesting] : []),
	];
	const inputs = controls.map(([, , input]) => input);
	return {
		key,
		label,
		prompt: `"${key}": Supply only the synchronous JavaScript function body as a string (max 4096 characters, no wrapper). Return a number without mutating input. ${instructions}\nfunction ${name}(${parameter}) {\n${original}\n}`,
		checks,
		async grade(value: unknown, signal?: AbortSignal): Promise<string[]> {
			signal?.throwIfAborted();
			if (typeof value !== "string" || value.length > 4096 || !value.trim()) return checks.map(({ id }) => id);
			const results = await runSolution(name, parameter, value, inputs, signal);
			const failed: string[] = [];
			for (const [i, control] of controls.entries()) {
				if (results[i] !== control[3]) failed.push(checks[i].id);
			}
			// A non-executable answer cannot demonstrate a reduction in nesting.
			if (
				key === "refactoring" &&
				(results.every((result) => result === null) || measureMaxNestingDepth(value) >= depth)
			) {
				failed.push(nesting.id);
			}
			return failed;
		},
	};
}

const firstAttempts = Array.from({ length: 32 }, (_, i): [number, number] => [i - 16, 2 * i - 25]);
const retries = firstAttempts.map(([id, delta]): [number, number] => [id, delta + 10]);

export const debugging = challenge(
	"debugging",
	"Debug transaction retries",
	"balance",
	"transactions",
	"Fix this bug: for integer [id, delta] pairs, sum only the first delta per id, starting at 0. Zero ids and deltas count. Ignore later retries even if separated or changed.",
	`let total = 0, last = 0;
for (const [id, delta] of transactions) {
  if (id !== last) total += delta;
  last = id;
}
return total;`,
	[
		["empty", "Start the balance at zero.", [], 0],
		[
			"signed",
			"Apply signed deltas separately for distinct ids.",
			[
				[4, -7],
				[2, 3],
				[9, -7],
			],
			-11,
		],
		[
			"zeroId",
			"Treat id 0 as a real first transaction.",
			[
				[0, 6],
				[0, 6],
			],
			6,
		],
		[
			"zeroDelta",
			"Record an id even when its first delta is zero.",
			[
				[3, 0],
				[3, 8],
				[4, 2],
			],
			2,
		],
		[
			"retry",
			"Remember all prior ids, not just the last one.",
			[
				[2, 7],
				[5, -3],
				[2, 7],
				[5, 9],
			],
			4,
		],
		[
			"batch",
			"Keep the first delta for every id across a long sequence of retries.",
			[...firstAttempts, ...retries],
			firstAttempts.reduce((sum, [, delta]) => sum + delta, 0),
		],
	],
);

const orders: [number, number][] = [];
let batchFees = 0;
for (let subtotal = -3; subtotal < 100; subtotal += 2) {
	orders.push([subtotal, 0], [subtotal, 1]);
	if (subtotal > 0) batchFees += subtotal < 50 ? 5 + 12 : 7;
}

export const refactoring = challenge(
	"refactoring",
	"Flatten shipping fees",
	"shippingFees",
	"orders",
	"Refactor this code for integer [subtotal, express] pairs (express is 0 or 1). Preserve the total fee at every boundary and strictly reduce maximum brace nesting in the body.",
	`let total = 0;
for (const [subtotal, express] of orders) {
  if (subtotal > 0) {
    if (subtotal < 50) {
      if (express) { total += 12; }
      else { total += 5; }
    } else {
      if (express) { total += 7; }
    }
  }
}
return total;`,
	[
		["empty", "Charge nothing for an empty batch.", [], 0],
		[
			"nonpositive",
			"Skip nonpositive orders even for express shipping.",
			[
				[-1, 0],
				[0, 1],
			],
			0,
		],
		[
			"standard",
			"Charge 5 for standard orders from 1 through 49.",
			[
				[1, 0],
				[49, 0],
			],
			10,
		],
		["express", "Charge 12 for express orders below 50 and above zero.", [[49, 1]], 12],
		[
			"threshold",
			"At 50 waive the base fee but retain the express surcharge.",
			[
				[50, 0],
				[50, 1],
			],
			7,
		],
		[
			"mixed",
			"Sum all orders, retaining express fees above 50.",
			[
				[80, 1],
				[23, 0],
				[51, 0],
				[8, 1],
			],
			24,
		],
		["batch", "Apply both shipping rates across the entire batch of orders.", orders, batchFees],
	],
);
