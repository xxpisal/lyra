import { afterEach, describe, expect, it, vi } from "vitest";
import { CODING_CHECKS, CODING_SUITE, CODING_TASKS } from "../src/coding-evaluation.ts";
import {
	applyImprovement,
	approveImprovement,
	EVALUATION_IDS,
	EVALUATION_SUITE,
	type EvaluationRun,
	evaluateHarness,
	formatCodingReminders,
	formatEvaluation,
	formatImprovementTrial,
	planImprovement,
	preferHarness,
	proposeImprovement,
	recordHarnessOutcome,
} from "../src/evaluation.ts";
import * as guardrails from "../src/guardrails.ts";
import * as handoff from "../src/handoff.ts";

function run(timestamp: string, failed: string[], suite = EVALUATION_SUITE): EvaluationRun {
	return { suite, timestamp, failed };
}

describe("coding failure memory", () => {
	const model = { provider: "private-provider", id: "private-model" };
	const [algorithm, debugging, refactoring, architecture, testing] = CODING_TASKS;
	const miss = debugging.checks[0];
	function coding(...failed: string[]): EvaluationRun {
		return { ...run("private-time", failed, CODING_SUITE), model };
	}

	it("compares only matching runs and resets after recovery, even on relapse", () => {
		const failed = coding(miss.id);
		const others = [
			{ ...failed, suite: "coding-v1" },
			{ ...failed, model: { ...model, provider: "other" } },
			{ ...failed, model: { ...model, id: "other" } },
			run("offline", ["budget.tokens"]),
		];
		const first = [...others, failed];
		expect(formatEvaluation("lessons", first, model)).toContain("First run");
		expect(formatCodingReminders(first, model)).toBe("");
		const active = [...first, ...others, failed, ...others];
		const report = formatEvaluation("lessons", active, model);
		expect(report).toContain(`${miss.id} (2 consecutive runs): ${miss.fix}`);
		expect(report).toContain("Rerun /evaluate coding");
		for (const command of ["evaluate", "insights"] as const) {
			expect(formatEvaluation(command, active, model)).toContain("/lessons coding");
		}
		const reminder = formatCodingReminders(active, model);
		expect(reminder).toContain("duplicate and reordered inputs");
		expect(reminder).not.toMatch(/private|budget|transaction|debugging\.empty/);
		expect(planImprovement(others, model)).toMatchObject({
			kind: "unavailable",
			message: expect.stringContaining("/evaluate coding"),
		});
		expect(planImprovement(first, model).kind).toBe("unavailable");
		expect(formatEvaluation("improve", first, model)).not.toContain("/improve verify");
		const latest = { ...failed, timestamp: "latest" };
		const mixed = [...first, ...others, latest, ...others];
		expect(planImprovement(mixed, model)).toEqual({
			kind: "ready",
			baseline: latest,
			targets: [miss.id],
			guidance: reminder,
		});
		expect(formatEvaluation("improve", mixed, model)).toContain("/improve verify coding");
		expect(planImprovement([...mixed, coding()], model).kind).toBe("unavailable");
		const recovered = [...active, coding(debugging.checks[1].id)];
		for (const runs of [recovered, [...recovered, failed]]) {
			expect(formatEvaluation("lessons", runs, model)).toContain("No active lessons");
			expect(formatEvaluation("evaluate", runs, model)).not.toContain("/lessons");
			expect(formatCodingReminders(runs, model)).toBe("");
		}
	});

	it("limits prompt text to the three strongest tasks, not checks or stored strings", () => {
		const longest = [testing.checks[0].id, testing.checks[1].id, "private-instruction"];
		const next = [...longest, architecture.checks[0].id];
		const all = coding(...next, algorithm.checks[0].id, miss.id, refactoring.checks[0].id);
		const once = algorithm.checks[1].id;
		const history = [coding(...longest), coding(...next), all, coding(...all.failed, once)];
		const plan = planImprovement(history, model);
		if (plan.kind !== "ready") throw new Error(plan.message);
		expect(plan.targets).toEqual([
			testing.checks[0].id,
			testing.checks[1].id,
			architecture.checks[0].id,
			algorithm.checks[0].id,
		]);
		expect(plan.guidance).toBe(formatCodingReminders(history, model));
		const report = formatImprovementTrial(plan, plan.targets);
		expect(report).toMatch(/^No improvement on targets/);
		expect(report).toContain(
			`Other recoveries: private-instruction, ${miss.id}, ${refactoring.checks[0].id}, ${once}`,
		);
		expect(report).toContain(`Baseline: private-time | ${CODING_SUITE} | private-provider/private-model`);
		expect(report).toContain(`Reminders tried:\n${plan.guidance}`);
		const recovered = formatImprovementTrial(plan, [miss.id]);
		expect(recovered).toMatch(/^All targets recovered/);
		expect(recovered).toContain(`Other unresolved failures: ${miss.id}`);
		expect(formatCodingReminders(history, model).split("\n")).toEqual([
			"Verify that regression tests fail before the fix and pass afterward.",
			"Review dependency direction and check for import cycles.",
			"Check algorithm behavior on empty inputs and boundary values.",
		]);
	});

	it("breaks automatic streaks on whole-task misses without hiding manual lessons", () => {
		const full = coding(...debugging.checks.map(({ id }) => id));
		const partial = coding(miss.id);
		for (const runs of [
			[full, full],
			[partial, full],
			[partial, full, partial],
		]) {
			expect(formatEvaluation("lessons", runs, model)).toContain(miss.id);
			expect(formatCodingReminders(runs, model)).toBe("");
			expect(planImprovement(runs, model).kind).toBe("unavailable");
		}
		expect(formatCodingReminders([full, partial, partial], model)).toContain("duplicate");
	});
});

describe("offline improvement trials", () => {
	const baseline = run("latest", ["budget.tokens"]);

	it("requires a failing current baseline and accepts a single miss", () => {
		for (const history of [[], [baseline, run("clean", [])]]) {
			expect(planImprovement(history)).toMatchObject({
				kind: "unavailable",
				message: expect.stringContaining("/evaluate"),
			});
			expect(formatEvaluation("improve", history)).not.toContain("/improve verify");
		}
		const history = [baseline, run("other", [], "legacy")];
		expect(formatEvaluation("improve", history)).toContain("/improve verify");
		const plan = planImprovement(history);
		if (plan.kind !== "ready") throw new Error(plan.message);
		expect(plan.targets).toEqual(["budget.tokens"]);
		const unchanged = formatImprovementTrial(plan, baseline.failed);
		expect(unchanged).toMatch(/^No improvement on targets/);
		expect(unchanged).toContain("Single trial; history unchanged");
		expect(unchanged).toContain(`Baseline: latest | ${EVALUATION_SUITE} | offline`);
		expect(unchanged).toContain(
			"Suggested fixes (not applied by this trial):\nbudget.tokens: Check checkTokenBudget",
		);
		expect(unchanged).toContain("Recovered targets: none\nUnresolved targets: budget.tokens");
		expect(formatImprovementTrial(plan, [])).toMatch(/^All targets recovered/);
		expect(history).toEqual([run("latest", ["budget.tokens"]), run("other", [], "legacy")]);
	});

	it("reports partial recovery but prioritizes every regression over a higher score", () => {
		const plan = planImprovement([run("before", EVALUATION_IDS.slice(0, 3))]);
		if (plan.kind !== "ready") throw new Error(plan.message);
		const partial = formatImprovementTrial(plan, ["firewall.block"]);
		expect(partial).toMatch(/^Partial improvement/);
		expect(partial).toContain("Recovered targets: permission.readonly, permission.install");
		expect(partial).toContain("Unresolved targets: firewall.block");
		const report = formatImprovementTrial(plan, ["budget.tokens", "handoff.extract"]);
		expect(report).toMatch(/^Regression detected/);
		expect(report).toContain("before: 3/6; after: 4/6");
		expect(report).toContain("Regressions: budget.tokens, handoff.extract");
		expect(report).toContain("Unresolved targets: none");
	});
});

describe("evaluateHarness", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("passes the same stable controls on repeated runs", () => {
		const now = "2026-01-01T00:00:00.000Z";
		vi.useFakeTimers();
		vi.setSystemTime(new Date(now));
		expect(EVALUATION_IDS).toEqual([
			"permission.readonly",
			"permission.install",
			"firewall.block",
			"quality.markdown",
			"budget.tokens",
			"handoff.extract",
		]);
		expect(evaluateHarness()).toEqual(run(now, [], "harness-v1"));
		expect(evaluateHarness()).toEqual(run(now, [], "harness-v1"));
	});

	it("records exceptions, false positives and missed blocks independently", () => {
		vi.spyOn(guardrails, "evaluatePermissionGate").mockImplementationOnce(() => {
			throw new Error("broken gate");
		});
		vi.spyOn(guardrails, "evaluateQualityGate").mockReturnValue("always blocked");
		vi.spyOn(guardrails, "checkTokenBudget").mockReturnValue(undefined);
		vi.spyOn(handoff, "extractHandoffNote").mockReturnValue("done");
		expect(evaluateHarness().failed).toEqual([
			"permission.readonly",
			"quality.markdown",
			"budget.tokens",
			"handoff.extract",
		]);
	});
});

describe("formatEvaluation", () => {
	const history = [
		run("first", ["budget.tokens", "handoff.extract"]),
		run("baseline", ["budget.tokens", "quality.markdown"]),
		run("other", ["permission.install"], "legacy"),
		run("latest", ["permission.install", "budget.tokens"]),
	];

	it.each(["evaluate", "insights", "improve", "lessons"] as const)(
		"explains empty and first-run %s reports",
		(command) => {
			for (const runs of [[], [run("other", [], "legacy")]]) {
				const empty = formatEvaluation(command, runs);
				expect(empty).toContain("No runs");
				expect(empty).toContain("/evaluate");
				expect(empty).toContain("no model scoring");
			}
			const first = formatEvaluation(command, [run("first", ["budget.tokens"])]);
			expect(first).toContain("First run");
			expect(first).toContain("no model scoring");
			expect(first).not.toContain("Regressions");
		},
	);

	it("compares and ranks only the selected coding suite, provider and model", () => {
		const model = { provider: "test", id: "org/model" };
		const [recovered, regressed] = CODING_CHECKS;
		const baseline = { ...run("before", [recovered.id], CODING_SUITE), model };
		const others = [
			{ ...baseline, timestamp: "retired", suite: "coding-v1" },
			{ ...baseline, timestamp: "provider", model: { ...model, provider: "other" } },
			{ ...baseline, timestamp: "model", model: { ...model, id: "org/Model" } },
		];
		const mixed = [
			baseline,
			...history,
			...others,
			{ ...baseline, timestamp: "after", failed: [regressed.id] },
			...others,
		];
		expect(formatEvaluation("insights", mixed)).toBe(formatEvaluation("insights", history));
		const report = formatEvaluation("evaluate", mixed, model);
		expect(report).toContain(`${CODING_SUITE} | test/org/model`);
		expect(report).toMatch(/5 engineering tasks.*checks.*not overall skill/i);
		expect(report).toContain("Algorithm: 8/9");
		expect(report).toContain("Debug transaction retries: 6/6");
		expect(report).toContain("Flatten shipping fees: 8/8");
		expect(report).toContain("Checkout dependency inversion: 5/5");
		expect(report).toContain("TTL cache regression tests: 6/6");
		expect(report).toContain(`after: ${CODING_CHECKS.length - 1}/${CODING_CHECKS.length} passed`);
		expect(report).toContain("Since before:");
		expect(report).toContain(`Regressions (1/${CODING_CHECKS.length - 1} previously passed checks): ${regressed.id}`);
		expect(report).toContain(`Recoveries (1): ${recovered.id}`);
		const insights = formatEvaluation("insights", mixed, model);
		expect(insights).toContain(`${recovered.id}: 1/2`);
		expect(insights).toContain(`${regressed.id}: 1/2`);
		const improve = formatEvaluation("improve", mixed, model);
		expect(improve).toContain(`1. ${regressed.id} (1/2 runs): ${regressed.fix}`);
		expect(improve).not.toContain(recovered.fix);
		expect(improve).toContain("Rerun /evaluate coding");
	});

	it("keeps the single-task baseline separate and reports each task's own failures", () => {
		const model = { provider: "test", id: "demo" };
		const old = { ...run("old", [], "coding-v1"), model };
		const latest = { ...run("new", ["testing.deadline", "architecture.cycles"], CODING_SUITE), model };
		for (const command of ["evaluate", "insights", "improve"] as const) {
			const report = formatEvaluation(command, [old, latest], model);
			expect(report).toContain("First run");
			expect(report).toContain("32/34 passed");
			expect(report).toContain("Algorithm: 9/9");
			expect(report).toContain("Checkout dependency inversion: 4/5");
			expect(report).toContain("TTL cache regression tests: 5/6");
		}
	});

	it("explains missing coding baselines and avoids a zero denominator", () => {
		const model = { provider: "test", id: "model" };
		const empty = formatEvaluation("insights", history, model);
		expect(empty).toContain("No runs");
		expect(empty).toContain("Run /evaluate coding");
		const first = {
			...run(
				"first",
				CODING_CHECKS.map(({ id }) => id),
				CODING_SUITE,
			),
			model,
		};
		expect(formatEvaluation("evaluate", [...history, first], model)).toContain("First run");
		const next = formatEvaluation("evaluate", [first, { ...first, failed: [] }], model);
		expect(next).toContain("no previously passed checks");
		expect(next).not.toContain("0/0");
		expect(next).toContain(`Recoveries (${CODING_CHECKS.length})`);
	});

	it("orders active lessons by consecutive failures, breaking ties in check order", () => {
		const latest = run("again", ["handoff.extract", "budget.tokens", "permission.install"]);
		const runs = [...history, latest, latest];
		const report = formatEvaluation("lessons", runs);
		expect(report.split("\n").slice(1, -1)).toEqual([
			expect.stringContaining("budget.tokens (5 consecutive runs): Check checkTokenBudget"),
			expect.stringContaining("permission.install (3 consecutive runs)"),
			expect.stringContaining("handoff.extract (2 consecutive runs)"),
		]);
		expect(report).toContain("Rerun /evaluate");
		for (const command of ["evaluate", "insights"] as const) {
			expect(formatEvaluation(command, runs)).toContain("/lessons.");
		}
	});

	it("compares the saved run with the nearest matching baseline", () => {
		const report = formatEvaluation("evaluate", history);
		expect(report).toContain("latest: 4/6 passed");
		expect(report).toContain("Since baseline:");
		expect(report).toContain("Regressions: permission.install\nRecoveries: quality.markdown");
		expect(report).not.toContain("handoff.extract");
	});

	it("counts historical failures only within this suite, even after recovery", () => {
		const report = formatEvaluation("insights", [...history, run("old", [], "legacy")]);
		expect(report).toContain("budget.tokens: 3/3");
		expect(report).toContain("permission.install: 1/3");
		expect(report).toContain("handoff.extract: 1/3");
	});

	it("ranks only active fixes by evidence and asks for verification", () => {
		const report = formatEvaluation("improve", history);
		expect(report).toContain("1. budget.tokens (3/3 runs)");
		expect(report).toContain("exact token limit");
		expect(report).toContain("2. permission.install (1/3 runs)");
		expect(report).toContain("--ignore-scripts");
		expect(report).not.toContain("evaluateQualityGate");
		expect(report).not.toContain("handoff.extract");
		expect(report).toContain("Rerun /evaluate");
		const clean = formatEvaluation("improve", [...history, run("clean", [])]);
		expect(clean).toContain("No active failures");
		expect(clean).not.toContain("checkTokenBudget");
	});
});

describe("harness outcome memory", () => {
	function outcome(
		harnessId: string,
		verified = true,
		suiteId = "suite-a",
		taskType: "implement" | "debug" | "review" | "verify" = "implement",
		tier: "fast" | "balanced" | "deep" = "balanced",
	) {
		return recordHarnessOutcome({ harnessId, tier, taskType, suiteId, verified });
	}

	it("returns no preference without two verified successes or a strictly better rate", () => {
		expect(
			preferHarness([outcome("coding"), outcome("reviewer", false)], "suite-a", "implement", "coding", "reviewer"),
		).toEqual({
			kind: "none",
		});
		expect(
			preferHarness([outcome("coding"), outcome("coding")], "suite-a", "implement", "coding", "reviewer"),
		).toEqual({ kind: "none" });
		const tied = [outcome("coding"), outcome("coding"), outcome("reviewer"), outcome("reviewer")];
		expect(preferHarness(tied, "suite-a", "implement", "coding", "reviewer")).toEqual({ kind: "none" });
		const sameRate = [
			outcome("coding"),
			outcome("coding"),
			outcome("coding", false),
			outcome("coding", false),
			outcome("reviewer"),
			outcome("reviewer", false),
		];
		expect(preferHarness(sameRate, "suite-a", "implement", "reviewer", "coding")).toEqual({ kind: "none" });
	});

	it("ignores outcomes from another suite or task type", () => {
		const mismatched = [
			outcome("coding", true, "suite-b"),
			outcome("coding", true, "suite-b"),
			outcome("coding", false, "suite-a", "debug"),
			outcome("coding", false, "suite-a", "debug"),
			outcome("reviewer", false, "suite-b"),
			outcome("reviewer", false, "suite-a", "review"),
		];
		expect(preferHarness(mismatched, "suite-a", "implement", "coding", "reviewer")).toEqual({ kind: "none" });
		const inScope = [outcome("coding"), outcome("coding"), outcome("reviewer"), outcome("reviewer", false)];
		expect(preferHarness([...mismatched, ...inScope], "suite-a", "implement", "reviewer", "coding")).toEqual({
			kind: "prefer",
			harnessId: "coding",
		});
	});

	it("does not keep task text, model output, paths, or errors", () => {
		const input = {
			harnessId: "coding",
			tier: "deep" as const,
			taskType: "verify" as const,
			suiteId: "suite-a",
			verified: true,
			task: "rewrite auth",
			output: "applied patch",
			path: "src/secret.ts",
			error: "EACCES",
		};
		const recorded = recordHarnessOutcome(input);
		expect(recorded).toEqual({
			kind: "recorded",
			harnessId: "coding",
			tier: "deep",
			taskType: "verify",
			suiteId: "suite-a",
			verified: true,
		});
		expect(recorded).not.toHaveProperty("task");
		expect(recorded).not.toHaveProperty("output");
		expect(recorded).not.toHaveProperty("path");
		expect(recorded).not.toHaveProperty("error");
		const leaked = { ...recorded, task: input.task, output: input.output, path: input.path, error: input.error };
		const preference = preferHarness(
			[leaked, leaked, recordHarnessOutcome({ ...input, harnessId: "reviewer", verified: false })],
			"suite-a",
			"verify",
			"reviewer",
			"coding",
		);
		expect(preference).toEqual({ kind: "prefer", harnessId: "coding" });
		expect(preference).not.toHaveProperty("task");
		expect(preference).not.toHaveProperty("path");
		expect(preference).not.toHaveProperty("error");
		expect(JSON.stringify(recorded)).not.toMatch(/rewrite|applied|secret|EACCES/);
		expect(JSON.stringify(preference)).not.toMatch(/rewrite|applied|secret|EACCES/);
	});

	it("prefers the harness with two verified successes and a higher verified rate", () => {
		const history = [
			outcome("coding", true, "suite-a", "implement", "fast"),
			outcome("coding", true, "suite-a", "implement", "deep"),
			outcome("reviewer", true, "suite-a", "implement", "balanced"),
			outcome("reviewer", false, "suite-a", "implement", "fast"),
		];
		expect(preferHarness(history, "suite-a", "implement", "reviewer", "coding")).toEqual({
			kind: "prefer",
			harnessId: "coding",
		});
		expect(preferHarness(history, "suite-a", "implement", "coding", "reviewer")).toEqual({
			kind: "prefer",
			harnessId: "coding",
		});
	});
});

describe("improvement approval gate", () => {
	const fields = {
		id: "fix-budget",
		title: "Tighten the token budget check",
		reason: "The limit check failed twice.",
		files: ["src/guardrails.ts"],
	};

	it("copies only id, title, reason, and files, dropping task text, output, and patch", () => {
		const input = {
			...fields,
			task: "private task text",
			output: "private model output",
			patch: "private patch diff",
			status: "approved" as const,
		};
		const proposal = proposeImprovement(input);
		expect(proposal).toEqual({ kind: "proposal", ...fields, status: "proposed" });
		expect(proposal.files).not.toBe(input.files);
		expect(proposal).not.toHaveProperty("task");
		expect(proposal).not.toHaveProperty("output");
		expect(proposal).not.toHaveProperty("patch");
		expect(JSON.stringify(proposal)).not.toMatch(/private task|private model|private patch/);
		input.files.push("src/secret.ts");
		expect(proposal.files).toEqual(["src/guardrails.ts"]);
	});

	it("leaves the proposal unchanged unless the approval id matches and approved is true", () => {
		const proposal = proposeImprovement(fields);
		expect(approveImprovement(proposal, { id: "other-fix", approved: true })).toBe(proposal);
		expect(approveImprovement(proposal, { id: fields.id, approved: false })).toBe(proposal);
		const approved = approveImprovement(proposal, { id: fields.id, approved: true });
		expect(approved).toEqual({ ...proposal, status: "approved" });
		expect(approved).not.toBe(proposal);
		expect(proposal.status).toBe("proposed");
		expect(approveImprovement(approved, { id: "other-fix", approved: true })).toBe(approved);
	});

	it("does not apply before approval and does not write files", () => {
		const input = {
			...fields,
			task: "private task text",
			output: "private model output",
			patch: "private patch diff",
		};
		const proposal = proposeImprovement(input);
		expect(applyImprovement(proposal)).toEqual({ kind: "not_approved" });
		expect(applyImprovement(approveImprovement(proposal, { id: "other-fix", approved: true }))).toEqual({
			kind: "not_approved",
		});
		const applied = applyImprovement(approveImprovement(proposal, { id: fields.id, approved: true }));
		expect(applied).toEqual({ kind: "approved", ...fields });
		expect(applied).not.toHaveProperty("patch");
		expect(applied).not.toHaveProperty("task");
		expect(applied).not.toHaveProperty("output");
		expect(JSON.stringify(applied)).not.toMatch(/private task|private model|private patch/);
	});
});
