// Session shim accounting, reminder selection and graded recovery evidence.
import { describe, expect, it } from "vitest";
import { CODING_SUITE, CODING_TASKS } from "../src/coding-evaluation.ts";
import { type EvaluationRun, formatCodingReminders } from "../src/evaluation.ts";
import { createInterventions } from "../src/interventions.ts";

const model = { provider: "local", id: "team/small" };
const [algorithm, debugging, refactoring, architecture, testing] = CODING_TASKS;
const miss = debugging.checks[0].id;

function run(...failed: string[]): EvaluationRun {
	return { suite: CODING_SUITE, model, failed, timestamp: "private-timestamp" };
}

const active = [run(miss), run(miss)];
const whole = run(...debugging.checks.map(({ id }) => id));

describe("session shim registry", () => {
	it("reports only fixed guidance IDs and purposes, even before any coding evaluations", () => {
		const { observe, report } = createInterventions();
		const initial = report();
		for (const id of ["private-prompt", "__proto__", "constructor", "permissions", "coding-unknown"]) {
			observe(id, true);
		}
		expect(report()).toBe(initial);
		const ids = [
			"routing-advice",
			"failure-nudge",
			"context-nudge",
			...CODING_TASKS.map(({ key }) => `coding-${key}`),
		];
		const lines = initial.split("\n").filter((line) => line.includes(": opportunities "));
		expect(lines).toHaveLength(ids.length);
		for (const id of ids) {
			const line = lines.find((entry) => entry.startsWith(`${id}: opportunities 0, firings 0 | `));
			expect(line).toMatch(/\| [A-Z].+\.$/);
		}
		expect(initial).toContain("No coding evidence yet");
	});

	it("counts detached observations independently, without treating inactivity as recovery", () => {
		const { observe, report, reset } = createInterventions();
		const initial = report();
		observe("routing-advice", true);
		observe("routing-advice", false);
		observe("failure-nudge", true);
		for (let i = 0; i < 1000; i++) observe("context-nudge", false);
		const text = report();
		expect(text).toContain("routing-advice: opportunities 2, firings 1");
		expect(text).toContain("failure-nudge: opportunities 1, firings 1");
		expect(text).toContain("context-nudge: opportunities 1000, firings 0");
		expect(text).toContain("Low activity is not proof");
		expect(text).toContain("comparable outcomes with and without");
		expect(text).not.toContain("retirement");
		expect(createInterventions().report()).toBe(initial);
		reset();
		expect(report()).toBe(initial);
		observe("context-nudge", true);
		expect(report()).toContain("context-nudge: opportunities 1, firings 1");
	});
});

describe("optional coding reminders", () => {
	it("preserves nonadaptive ranking, cap and wording, counting tasks rather than checks", () => {
		const interventions = createInterventions();
		const repeated = run(...CODING_TASKS.map(({ checks }) => checks[0].id), testing.checks[1].id);
		const history = [run(testing.checks[0].id), repeated, repeated];
		for (const runs of [[], [repeated], [whole, whole], history, [...history, run()]]) {
			expect(interventions.reminders(runs, model, undefined, false)).toBe(formatCodingReminders(runs, model));
		}
		const report = interventions.report();
		for (const task of [testing, algorithm, debugging]) {
			expect(report).toContain(`coding-${task.key}: opportunities 1, firings 1`);
			expect(report).toContain(`${task.key}: eligible 1, injected 1, deferred 0`);
		}
		for (const task of [refactoring, architecture]) {
			expect(report).toContain(`coding-${task.key}: opportunities 1, firings 0`);
			expect(report).toContain(`${task.key}: eligible 1, injected 0, deferred 1`);
		}
	});

	it("applies relevance before ranking and never puts prompt or history text into guidance or reports", () => {
		const interventions = createInterventions();
		const repeated = run(...CODING_TASKS.map(({ checks }) => checks[0].id), "private-output");
		const history = [repeated, repeated];
		const prompts = ["Merge intervals", "Debug a bug", "Refactor code", "Review dependencies", "Write tests"];
		for (const [index, prompt] of prompts.entries()) {
			const failure = run(CODING_TASKS[index].checks[0].id);
			expect(interventions.reminders(history, model, `${prompt}: private-prompt`, true)).toBe(
				formatCodingReminders([failure, failure], model),
			);
		}
		for (const prompt of [undefined, "Summarize the README"]) {
			expect(interventions.reminders(history, model, prompt, true)).toBe("");
		}
		expect(interventions.reminders(history, model, prompts.join(" and "), true)).toBe(
			formatCodingReminders(history, model),
		);
		expect(interventions.report()).toContain("debugging: eligible 8, injected 2, deferred 6");
		expect(interventions.report()).toContain("testing: eligible 8, injected 1, deferred 7");
		expect(interventions.report()).not.toContain("private");
		expect(repeated.failed).toHaveLength(CODING_TASKS.length + 1);
	});

	it("does not turn isolated, different, or missing-task failures into eligibility", () => {
		const interventions = createInterventions();
		for (const history of [[run(miss)], [run(miss), run(debugging.checks[1].id)], [run(miss), whole, run(miss)]]) {
			expect(interventions.reminders(history, model, "Fix the bug", true)).toBe("");
		}
		expect(interventions.report()).toContain("debugging: eligible 0, injected 0, deferred 0 | clean 0/2");
	});
});

describe("session evidence", () => {
	it("never recommends retirement from deferrals, repeated observations, or weak recovery", () => {
		const interventions = createInterventions();
		for (let i = 0; i < 20; i++) interventions.reminders(active, model, "Write tests", true);
		expect(interventions.report()).toContain("debugging: eligible 20, injected 0, deferred 20 | clean 0/2");
		expect(interventions.report()).not.toContain("retirement");
		for (const runs of [
			[...active, run(), run()],
			[...active, whole, run(), run(), run()],
			[run(miss), run(debugging.checks[1].id), run(), run(), run()],
			[run(), run(), run(), run(), run()],
		]) {
			for (let i = 0; i < 4; i++) interventions.reminders(runs, model, "Debug", true);
			expect(interventions.report()).not.toContain("retirement");
		}
	});

	it("requires same-suite, provider and model recovery and leaves relapsed reminders intact", () => {
		const interventions = createInterventions();
		const other = { ...model, provider: "remote" };
		const foreign = [
			{ ...run(), model: other },
			{ ...run(), model: { ...model, id: "small" } },
			{ ...run(), suite: "coding-v1" },
		];
		const history = [...active, ...foreign];
		expect(interventions.reminders(history, model, "Debug", true)).toBe(formatCodingReminders(active, model));
		const otherHistory = active.map((entry) => ({ ...entry, model: other }));
		interventions.reminders(otherHistory, other, "Read", true);
		expect(interventions.report()).not.toContain("retirement");
		const recovered = [...history, run(), run(), run()];
		expect(interventions.reminders(recovered, { ...model }, "Debug", true)).toBe("");
		const report = interventions.report();
		expect(report).toContain("local/team/small:");
		expect(report).toContain("remote/team/small:");
		expect(report).toContain("debugging: eligible 1, injected 0, deferred 1 | clean 0/2");
		expect(report).toContain(
			"debugging: eligible 1, injected 1, deferred 0 | clean 3/5, 3 consecutive | consider retirement",
		);
		expect(report.match(/retirement/g)).toHaveLength(1);
		interventions.reminders([...recovered, run(miss)], model, "Debug", true);
		expect(interventions.report()).not.toContain("retirement");
		expect(interventions.reminders([...recovered, ...active], model, "Debug", true)).toBe(
			formatCodingReminders(active, model),
		);
		expect(interventions.report()).toContain("debugging: eligible 2, injected 2, deferred 0");
	});

	it("bounds models and evidence, and clears all summaries and counters on reset", () => {
		const interventions = createInterventions();
		const initial = interventions.report();
		for (let i = 0; i < 9; i++) {
			const selected = { ...model, id: `model-${i}` };
			const history = Array.from({ length: 15 }, () => ({ ...run(miss), model: selected }));
			interventions.reminders(history, selected, "Debug", true);
		}
		expect(interventions.report()).toContain("coding-debugging: opportunities 9, firings 9");
		expect(interventions.report()).not.toContain("model-0");
		expect(interventions.report()).toContain("model-8");
		expect(interventions.report()).toContain("clean 0/8");
		expect(createInterventions().report()).toBe(initial);
		interventions.reset();
		expect(interventions.report()).toBe(initial);
	});
});
