import { describe, expect, it } from "vitest";
import { architecture, testing } from "../src/engineering-challenges.ts";

for (const task of [architecture, testing]) {
	it(`${task.key} rejects missing, empty and malformed answers with only its own ordered failures`, () => {
		const ids = task.checks.map(({ id }) => id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.every((id) => id.startsWith(`${task.key}.`))).toBe(true);
		for (const value of [undefined, null, {}, "[]", [], [null]]) expect(task.grade(value)).toEqual(ids);
	});
}

describe("architecture", () => {
	const wiring = [
		["root", "checkout"],
		["root", "adapter"],
	];
	const core = [
		["checkout", "port"],
		["adapter", "port"],
	];
	const payment = ["adapter", "sdk"];
	const graph = [...wiring, ...core, payment];

	it("accepts direct or indirect sdk access from the adapter in any order", () => {
		expect(architecture.grade(graph)).toEqual([]);
		expect(architecture.grade([["helper", "sdk"], ...core, ["adapter", "helper"], ...wiring])).toEqual([]);
	});

	it("requires both direct port imports, sdk access and direct root wiring", () => {
		for (const edge of core)
			expect(architecture.grade(graph.filter((item) => item !== edge))).toEqual(["architecture.port"]);
		expect(architecture.grade([...wiring, ...core])).toEqual(["architecture.infrastructure"]);
		expect(architecture.grade([...core, payment, ["root", "helper"], ["helper", "adapter"], wiring[0]])).toEqual([
			"architecture.wiring",
		]);
	});

	it("checks forbidden paths, including indirect dependencies and reversed wiring", () => {
		expect(architecture.grade([...graph, ["checkout", "sdk"]])).toEqual(["architecture.direction"]);
		expect(architecture.grade([...graph, ["helper", "sdk"], ["port", "helper"]])).toEqual(["architecture.direction"]);
		expect(architecture.grade([...graph, ["adapter", "checkout"]])).toEqual(["architecture.infrastructure"]);
		expect(architecture.grade([...graph, ["sdk", "port"]])).toEqual(["architecture.infrastructure"]);
		expect(architecture.grade([...graph, ["port", "root"]])).toEqual([
			"architecture.direction",
			"architecture.infrastructure",
			"architecture.wiring",
			"architecture.cycles",
		]);
	});

	it("finds disconnected self-imports and multi-hop cycles", () => {
		expect(architecture.grade([...graph, ["helper", "helper"]])).toEqual(["architecture.cycles"]);
		expect(architecture.grade([...graph, ["checkout", "helper"], ["helper", "checkout"]])).toEqual([
			"architecture.cycles",
		]);
	});

	it("rejects duplicate, unknown, malformed and oversized edge lists", () => {
		const ids = architecture.checks.map(({ id }) => id);
		for (const edge of [payment, ["checkout", "db"], ["port"], ["root", "sdk", "helper"]]) {
			expect(architecture.grade([...graph, edge])).toEqual(ids);
		}
		const names = ["checkout", "port", "adapter", "sdk", "helper"];
		expect(architecture.grade(names.flatMap((a) => names.map((b) => [a, b])))).toEqual(ids);
	});
});

describe("testing", () => {
	const expiry = { ttl1: 1, gap: 1, ttl2: 3, delay: 3, expected: 0 };
	const zero = { ttl1: 0, gap: 0, ttl2: 0, delay: 1, expected: 0 };
	const immediate = { ttl1: 1, gap: 0, ttl2: 0, delay: 0, expected: 0 };
	const overwrite = { ttl1: 5, gap: 1, ttl2: 4, delay: 3, expected: 2 };
	const extension = { ttl1: 5, gap: 1, ttl2: 100, delay: 4, expected: 2 };

	it("accepts separate or combined counterexamples, including immediate expiry", () => {
		expect(testing.grade([expiry, zero, overwrite, extension])).toEqual([]);
		expect(testing.grade([immediate, expiry, overwrite])).toEqual([]);
	});

	it("requires both controls even when immediate expiry detects all four bugs", () => {
		expect(testing.grade([immediate])).toEqual(["testing.controls"]);
		expect(testing.grade([immediate, expiry])).toEqual(["testing.controls"]);
		expect(testing.grade([immediate, overwrite])).toEqual(["testing.controls"]);
		expect(testing.grade([immediate, overwrite, { ...expiry, delay: 4 }])).toEqual(["testing.controls"]);
	});

	it("does not count incorrect predictions toward either control", () => {
		const failures = ["testing.accuracy", "testing.controls"];
		expect(testing.grade([immediate, expiry, { ...overwrite, expected: 0 }])).toEqual(failures);
		expect(testing.grade([immediate, overwrite, { ...expiry, expected: 2 }])).toEqual(failures);
	});

	it("credits only observable differences, not merely exercising a write or a boundary", () => {
		expect(testing.grade([expiry, zero, overwrite])).toEqual(["testing.deadline"]);
		expect(testing.grade([extension])).toEqual(["testing.controls", "testing.inclusive", "testing.zero"]);
		expect(testing.grade([expiry, zero])).toEqual(["testing.controls", "testing.overwrite", "testing.deadline"]);
		expect(testing.grade([zero, extension])).toEqual(["testing.controls", "testing.inclusive"]);
		expect(testing.grade([expiry, extension])).toEqual(["testing.zero"]);
	});

	it("never credits a wrong expected result but keeps valid detections", () => {
		const wrong = { ...extension, expected: 1 };
		expect(testing.grade([wrong, expiry, zero])).toEqual([
			"testing.accuracy",
			"testing.controls",
			"testing.overwrite",
			"testing.deadline",
		]);
		expect(testing.grade([wrong, expiry, zero, extension])).toEqual(["testing.accuracy"]);
	});

	it("rejects extra fields, missing fields, invalid numbers and oversized suites", () => {
		const ids = testing.checks.map(({ id }) => id);
		for (const invalid of [
			{},
			...[{ ttl1: -1 }, { gap: 101 }, { ttl2: 0.5 }, { delay: "1" }, { expected: 3 }, { extra: 0 }].map((patch) => ({
				...expiry,
				...patch,
			})),
		]) {
			expect(testing.grade([extension, invalid])).toEqual(ids);
		}
		expect(testing.grade(Array(9).fill(extension))).toEqual(ids);
	});
});
