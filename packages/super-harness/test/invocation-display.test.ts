// Invocation-only presentation, timing and redaction.
import { stripVTControlCharacters as plain } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InvocationDisplay, invocationRail, invocationSummary, invocationTitle } from "../src/invocation-display.ts";
import type { InvokeHarnessOutcome } from "../src/types.ts";

const theme = { getColorMode: () => "truecolor", fg: (_color: string, text: string) => text } as Theme;
const start = {
	kind: "start",
	id: "reviewer:a",
	harnessId: "reviewer",
	tool: "bash",
	args: { command: "hidden" },
} as const;
const usage = { input: 4, output: 3, totalTokens: 7, cost: 0, cacheRead: 0, cacheWrite: 0 };
const base = { usage, turns: 1, task: "hidden", handoffNote: "hidden" };
const outcome: InvokeHarnessOutcome = {
	mode: "parallel",
	usage,
	results: [
		{ ...base, kind: "completed", harnessId: "reviewer", output: "hidden" },
		{ ...base, kind: "failed", harnessId: "qa", partialOutput: "hidden", error: "hidden" },
		{ ...base, kind: "aborted", harnessId: "qa", partialOutput: "hidden" },
	],
};

describe("InvocationDisplay", () => {
	beforeEach(() => {
		vi.stubEnv("TERM", "xterm");
		vi.stubEnv("LYRA_REDUCED_MOTION", "0");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("labels invocation modes and honors terminal color depth", () => {
		const title = invocationTitle(theme, "parallel", 2);
		expect(plain(title)).toBe("HARNESS · PARALLEL · 2 AGENTS");
		expect(title).toContain("38;2;255;255;255");
		const indexed = { getColorMode: () => "256color" } as Theme;
		expect(invocationTitle(indexed, "single", 1, "reviewer")).toContain("38;5;");
		expect(plain(invocationTitle(theme, "chain", 1))).toBe("HARNESS · CHAIN · 1 STEP");
	});

	it("animates waiting and running rows without shifting columns or animating finished tools", () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(0);
		const activity = new InvocationDisplay();
		activity.workerStarted("reviewer");
		const live = activity.live(theme, false);
		const frame = () => plain(live.render(80).join("\n")).trimEnd();
		expect(frame()).toContain("REVIEW  [··] RUNNING");
		clock.mockReturnValue(150);
		expect(frame()).toContain("REVIEW  [•·] RUNNING");
		activity.record(start);
		clock.mockReturnValue(270);
		const first = frame();
		expect(first).toContain("❯_   RUNNING");
		clock.mockReturnValue(360);
		expect(frame()).toContain("❯▏   RUNNING");
		expect(visibleWidth(frame())).toBe(visibleWidth(first));
		activity.record({ ...start, kind: "end", isError: false, result: null });
		activity.workerDone("reviewer");
		const done = frame();
		expect(done).toContain("✓ DONE 210MS");
		clock.mockReturnValue(600);
		expect(frame()).toBe(done);
	});

	it("refreshes live rows and aligns status and timing by display width", () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(100);
		const activity = new InvocationDisplay();
		activity.workerStarted("reviewer");
		const live = activity.live(theme, false);
		const frame = () => plain(live.render(100).join("\n"));
		expect(frame()).toContain("REVIEWER » REVIEW");
		activity.record(start);
		clock.mockReturnValue(187);
		expect(frame()).toContain("REVIEWER » BASH  ❯_   RUNNING 87MS");
		activity.record({ ...start, kind: "end", isError: false, result: null });
		expect(frame()).toContain("REVIEWER » BASH         ✓ DONE  87MS");
		activity.record({ ...start, harnessId: "界" });
		clock.mockReturnValue(1387);
		const [done, running] = plain(activity.render(theme, false, false)).split("\n");
		expect(visibleWidth(done.split("✓ DONE")[0])).toBe(visibleWidth(running.split("RUNNING")[0]));
		expect(visibleWidth(done.split("87MS")[0])).toBe(visibleWidth(running.split("1.2S")[0]));
		activity.finish();
		expect(frame()).toContain("INTERRUPTED");
		expect(frame()).not.toMatch(/hidden|RUNNING|1.2S/);
	});

	it("removes a finished parallel worker while another continues", () => {
		const display = new InvocationDisplay();
		display.workerStarted("reviewer");
		display.workerStarted("verify");
		const live = display.live(theme, false);
		expect(plain(live.render(80).join(""))).toContain("VERIFY » VERIFY");
		expect(plain(live.render(80).join(""))).toContain("2 RUNNING IN PARALLEL");
		display.workerDone("verify");
		const frame = plain(live.render(80).join(""));
		expect(frame).not.toContain("VERIFY");
		expect(frame).toContain("REVIEWER » REVIEW");
	});

	it("tracks simultaneous attempts of the same specialist separately", () => {
		const display = new InvocationDisplay();
		display.workerStarted("reviewer", "first");
		display.workerStarted("reviewer", "second");
		display.record({ ...start, id: "first:tool" });
		display.workerDone("unmatched");
		const live = display.live(theme, false);
		expect(plain(live.render(80).join(""))).toContain("REVIEWER » REVIEW");
		display.workerDone("second");
		expect(plain(live.render(80).join(""))).not.toContain("REVIEWER » REVIEW");
	});

	it("reports each result in order and only reports frozen invocation time", () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(100);
		const activity = new InvocationDisplay();
		const summary = () => plain(invocationSummary(theme, outcome, "total:7", activity));
		expect(summary()).toBe("  1/3 WORKERS RETURNED · QA FAILED · QA STOPPED · NO REVIEW VERDICT · TOTAL:7");
		expect(plain(invocationSummary(theme, outcome, "total:7", activity, "expanded"))).toBe(
			"  REVIEWER  ✓ DONE\n  QA        × FAILED\n  QA        – STOPPED\n  TOTAL:7",
		);
		expect(plain(invocationSummary(theme, outcome, "total:7"))).toBe(summary());
		clock.mockReturnValue(1600);
		activity.finish();
		clock.mockReturnValue(5000);
		activity.finish();
		expect(summary()).toContain("TOTAL:7 · 1.5S");
	});

	it("shows observed activity and blockers, never worker claims or raw errors in compact mode", () => {
		const activity = new InvocationDisplay();
		const edit = { ...start, tool: "edit" };
		activity.record(edit);
		activity.record({ ...edit, kind: "end", isError: false, result: null });
		activity.record(start);
		activity.record({ ...start, kind: "end", isError: true, result: null });
		const results: InvokeHarnessOutcome["results"] = [
			{ ...base, kind: "completed", harnessId: "verify", output: "test: exit 0" },
			{
				...base,
				kind: "completed",
				harnessId: "reviewer",
				output: '<review verdict="request_changes">hidden</review>',
			},
			...outcome.results.slice(1),
		];
		const text = plain(invocationSummary(theme, { ...outcome, results }, "", activity));
		expect(text).toContain("CHANGES REQUESTED · VERIFICATION UNCONFIRMED");
		expect(text).toContain("RECENT: 1 WRITE · 1 TOOL ERROR");
		expect(text).not.toMatch(/passed|hidden|\n/i);
	});

	it.each([
		["Tests exited with code 1", "VERIFY REPORTED FAILURE"],
		["check: exit 0; lint exit status 127", "VERIFY REPORTED FAILURE"],
		["Checks blocked", "VERIFY BLOCKED"],
		["Not sure", "VERIFY EXIT UNKNOWN"],
	])("surfaces %s in both summaries", (output, expected) => {
		const results: InvokeHarnessOutcome["results"] = [{ ...base, kind: "completed", harnessId: "verify", output }];
		for (const view of ["compact", "expanded"] as const) {
			const text = plain(invocationSummary(theme, { ...outcome, results }, "", undefined, view));
			expect(text).toContain(expected);
			expect(text).not.toContain("DONE");
		}
	});

	it("bounds history, hides unsafe edits and retains safe expanded diffs", () => {
		const activity = new InvocationDisplay();
		for (let i = 0; i < 25; i++) {
			const call = { ...start, id: String(i), tool: "edit", args: { path: i === 24 ? ".env" : `file-${i}` } };
			activity.record(call);
			activity.record({ ...call, kind: "end", isError: i === 23, result: { details: { diff: `+1 change-${i}` } } });
		}
		const compact = plain(activity.render(theme, false, true));
		expect(compact.split("\n")).toHaveLength(3);
		expect(compact).toMatch(/file-23 +× FAILED/);
		expect(compact).not.toMatch(/change|\.env/);
		const expanded = activity.render(theme, true, true);
		expect(expanded).toContain("+1 change-22");
		expect(expanded).not.toMatch(/file-4\b|change-2[34]|\.env/);
	});

	it("sanitizes agent and tool labels before uppercasing in every compact view", () => {
		const activity = new InvocationDisplay();
		const harnessId = `agent\x1b[2J\n\u202e sk-${"a".repeat(26)}`;
		activity.workerStarted(harnessId);
		const live = activity.live(theme, false);
		const waiting = live.render(100).join("");
		activity.workerDone(harnessId);
		activity.record({ ...start, harnessId, tool: harnessId });
		const result = { ...outcome, results: [{ ...outcome.results[0], harnessId }] };
		for (const text of [
			waiting,
			activity.render(theme, false, false),
			invocationTitle(theme, "single", 1, harnessId),
			invocationSummary(theme, result, ""),
		]) {
			expect(plain(text)).toContain("AGENT [REDACTED");
			expect(text).not.toMatch(/aaaa|\x1b\[2J|\n|\u202e/i);
		}
	});
});

it("shows swarm worker outcomes and persisted totals only in compact rail mode", () => {
	const original = vi.fn();
	const renderer = invocationRail("run_swarm", { renderCall: vi.fn(), renderResult: original });
	const render = renderer.renderResult!;
	const context = { rail: true, durationMs: 1500 } as Parameters<typeof render>[3];
	const swarm = { surfaceResults: outcome.results, patternResults: [], usage, bucket: "degraded" };
	const result = { content: [], details: { kind: "completed", outcome: swarm } };
	const options = { expanded: false, isPartial: false };
	const raw = render(result, options, theme, context).render(100).join("\n");
	const text = plain(raw);
	expect(text).toMatch(/FAILED[\s\S]*STOPPED[\s\S]*7 TOKENS · \$0.0000 · 1.5S[\s\S]*TRIAGE · DEGRADED/);
	expect(swarm.bucket).toBe("degraded");
	expect(raw).not.toContain("\x1b[48");
	render(result, { ...options, expanded: true }, theme, context);
	expect(original).toHaveBeenCalledOnce();
});

describe.each([false, true])("rail status with expanded=%s", (expanded) => {
	const [done, failed, aborted] = outcome.results;
	const swarm = { surfaceResults: [done], patternResults: [], usage, bucket: "degraded" };
	it.each([
		["invoke_harness", outcome, "error"],
		["invoke_harness", { ...outcome, results: [aborted] }, "cancelled"],
		["run_swarm", swarm, "warning"],
		["run_swarm", { ...swarm, patternResults: [aborted] }, "cancelled"],
		["run_swarm", { ...swarm, judgeResult: failed }, "error"],
	] as const)("signals %s nested outcome %o as %s", (name, value, status) => {
		const render = invocationRail(name, { renderCall: vi.fn(), renderResult: vi.fn() }).renderResult!;
		const setRailStatus = vi.fn();
		const context = { rail: true, setRailStatus } as unknown as Parameters<typeof render>[3];
		render(
			{ content: [], details: { kind: "completed", outcome: value } },
			{ expanded, isPartial: false },
			theme,
			context,
		);
		expect(setRailStatus).toHaveBeenCalledExactlyOnceWith(status);
	});

	it("delegates malformed replay, partial and non-rail results without signalling", () => {
		const original = vi.fn();
		const render = invocationRail("invoke_harness", { renderCall: vi.fn(), renderResult: original }).renderResult!;
		const setRailStatus = vi.fn();
		const context = { rail: true, setRailStatus } as unknown as Parameters<typeof render>[3];
		const error = { content: [], details: { kind: "error", error: "invalid" } };
		const options = { expanded, isPartial: false };
		render(error, { ...options, isPartial: true }, theme, context);
		render(error, options, theme, { ...context, rail: false });
		for (const results of [[done], [failed, null], undefined]) {
			render(
				{ content: [], details: { kind: "completed", outcome: { ...outcome, results } } },
				options,
				theme,
				context,
			);
		}
		expect(original).toHaveBeenCalledTimes(5);
		expect(setRailStatus).not.toHaveBeenCalled();
		render(error, options, theme, context);
		expect(setRailStatus).toHaveBeenCalledExactlyOnceWith("error");
	});
});
