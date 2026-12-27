import { describe, expect, it } from "vitest";
import { debugging, refactoring } from "../src/implementation-challenges.ts";

const balance = `const seen = new Set();
let sum = 0;
for (const [id, delta] of transactions) {
  if (seen.has(id)) continue;
  seen.add(id);
  sum += delta;
}
return sum;`;

const fees = `let total = 0;
for (const [subtotal, express] of orders) {
  if (subtotal <= 0) continue;
  total += (subtotal < 50 ? 5 : 0) + 7 * express;
}
return total;`;

function originalBody(prompt: string) {
	return prompt.slice(prompt.indexOf("{\n") + 2, prompt.lastIndexOf("\n}"));
}

describe("debugging", () => {
	it("accepts a first-write-wins fix at the size limit", async () => {
		expect(await debugging.grade(balance.padEnd(4096))).toEqual([]);
	});

	it("isolates both defects in the supplied code", async () => {
		expect(await debugging.grade(originalBody(debugging.prompt))).toEqual([
			"debugging.zeroId",
			"debugging.retry",
			"debugging.batch",
		]);
	});

	it("catches discarding zero deltas before recording the id", async () => {
		expect(await debugging.grade(balance.replace("seen.has(id)", "!delta || seen.has(id)"))).toEqual([
			"debugging.zeroDelta",
		]);
	});
});

describe("refactoring", () => {
	it("accepts a flat equivalent and rejects unchanged nesting even after renaming", async () => {
		expect(await refactoring.grade(fees)).toEqual([]);
		const legacy = originalBody(refactoring.prompt);
		for (const body of [legacy, legacy.replaceAll("total", "amount")]) {
			expect(await refactoring.grade(body)).toEqual(["refactoring.nesting"]);
		}
	});

	it("distinguishes the free shipping threshold from the zero cutoff", async () => {
		expect(await refactoring.grade(fees.replace("< 50", "<= 50"))).toEqual(["refactoring.threshold"]);
		expect(await refactoring.grade(fees.replace("<= 0", "< 0"))).toEqual(["refactoring.nonpositive"]);
	});
});

it("rejects solutions that only process the first four entries", async () => {
	const limitedBalance = balance.replace("of transactions", "of transactions.slice(0, 4)");
	const limitedFees = fees.replace("of orders", "of orders.slice(0, 4)");
	expect(await debugging.grade(limitedBalance)).toEqual(["debugging.batch"]);
	expect(await refactoring.grade(limitedFees)).toEqual(["refactoring.batch"]);
});

for (const task of [debugging, refactoring]) {
	it(`${task.key} fails all checks in order on missing, malformed or nonnumeric answers`, async () => {
		const ids = task.checks.map(({ id }) => id);
		for (const value of [
			undefined,
			null,
			{ body: fees },
			[balance],
			" ",
			fees.padEnd(4097),
			"return (",
			"return '0'",
		]) {
			expect(await task.grade(value)).toEqual(ids);
		}
	});
}
