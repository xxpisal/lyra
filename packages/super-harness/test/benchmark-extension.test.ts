// Check the offline gate with fixed medians, never wall-clock timings in CI.
import { describe, expect, it } from "vitest";
import { compare, environment, readBaseline } from "../scripts/benchmark-extension.ts";

const median = {
	readyMs: 400,
	readyCpuMs: 600,
	readyGcMiB: 200,
	promptGcMiB: 210,
	defaultEstTokens: 1500,
	adaptiveEstTokens: 1200,
	default_repeatUs: 100,
	adaptive_repeatUs: 100,
	delegationMs: 10,
};

describe("offline extension regression gate", () => {
	it("does not turn aspirational targets into failures, including at the relative limits", () => {
		const baseline = readBaseline({ environment, median });
		const current = { ...median, readyMs: 500, readyGcMiB: 220, defaultEstTokens: 1575, delegationMs: 13.5 };
		expect(compare(baseline, current).filter((row) => row.regression)).toEqual([]);
	});

	it("flags each independent increase and ignores improvements and unrelated metrics", () => {
		const rows = compare(median, {
			...median,
			readyMs: 501,
			readyGcMiB: 221,
			defaultEstTokens: 1576,
			adaptive_repeatUs: 50,
			peakMiB: 900,
		});
		expect(rows.filter((row) => row.regression).map((row) => row.key)).toEqual([
			"readyMs",
			"readyGcMiB",
			"defaultEstTokens",
		]);
	});

	it.each(["node", "fixture", "cpu", "samples", "repeats"])("rejects mismatched %s", (key) => {
		expect(() => readBaseline({ environment: { ...environment, [key]: "different" }, median })).toThrow(
			/Incompatible/,
		);
	});

	it.each([0, -1, Number.NaN, Infinity, "400", null])("rejects invalid startup baseline %s", (readyMs) => {
		expect(() => readBaseline({ environment, median: { ...median, readyMs } })).toThrow(/readyMs/);
	});

	it("does not silently skip missing metrics", () => {
		expect(() => readBaseline({ environment, median: {} })).toThrow(/readyMs/);
		expect(() => compare(median, {})).toThrow(/readyMs/);
	});
});
