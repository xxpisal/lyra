// Text reports compare observed outcomes, not inferred causes or changes to the harness.
import { tasksForSuite } from "./tasks.ts";
import type { Arm, BenchmarkRun, Trial } from "./types.ts";

const arms = ["pi", "lyra"] as const;
const names = { pi: "Pi", lyra: "Lyra" };

/** History is oldest first and includes the reported run last, possibly reloaded from disk. */
export function formatReport(run: BenchmarkRun, history: BenchmarkRun[]): string {
	const previous = history
		.slice(0, -1)
		.findLast((entry) => entry.suite === run.suite && entry.model === run.model && entry.thinking === run.thinking);
	const pi = summarize(run, "pi");
	const lyra = summarize(run, "lyra");
	const lines = [
		header(run),
		`Pi: ${metrics(pi)}`,
		`Lyra: ${metrics(lyra)}`,
		`Lyra minus Pi: ${delta(lyra, pi)}`,
		...pairedResults(run),
	];
	if (previous) {
		lines.push(`Change since ${previous.date} (same suite, model and thinking):`);
		lines.push(`Pi: ${delta(pi, summarize(previous, "pi"))}`, `Lyra: ${delta(lyra, summarize(previous, "lyra"))}`);
	} else {
		lines.push("No comparable prior run.");
	}
	lines.push(...recommendations(run, previous));
	return lines.join("\n");
}

/** Show older scores in insertion order followed by the latest comparison. */
export function formatHistory(history: BenchmarkRun[]): string {
	const latest = history.at(-1);
	if (!latest) return "No benchmark runs recorded.";
	const lines = history.slice(0, -1).map((run) => {
		const scores = arms.map((arm) => {
			const { passed, count } = summarize(run, arm);
			return `${names[arm]} ${passed}/${count}`;
		});
		return `${header(run)} | ${scores.join(" vs ")} passed`;
	});
	lines.push(formatReport(latest, history));
	return lines.join("\n");
}

function header(run: BenchmarkRun): string {
	return `${run.date} | ${run.suite} | ${run.model} | thinking: ${run.thinking}`;
}

function summarize(run: BenchmarkRun, arm: Arm) {
	const totals = {
		count: tasksForSuite(run.suite).length,
		passed: 0,
		regressions: 0,
		tokens: 0,
		cost: 0,
		elapsedMs: 0,
		requests: 0,
		delegations: 0,
	};
	for (const trial of run.trials) {
		if (trial.arm !== arm) continue;
		if (trial.status === "passed") totals.passed++;
		if (trial.regression) totals.regressions++;
		totals.tokens += trial.tokens;
		totals.cost += trial.cost;
		totals.elapsedMs += trial.elapsedMs;
		totals.requests += trial.requests;
		totals.delegations += trial.delegations;
	}
	return totals;
}

type Totals = ReturnType<typeof summarize>;

function metrics(t: Totals): string {
	return `${t.passed}/${t.count} passed, ${t.regressions} regressions, ${t.tokens} tokens, ${t.requests} requests, ${t.delegations} delegations, cost $${t.cost.toFixed(6)}, duration ${t.elapsedMs} ms`;
}

function signed(value: number): string {
	return value > 0 ? `+${value}` : String(value);
}

function delta(now: Totals, before: Totals): string {
	const cost = Number((now.cost - before.cost).toFixed(6));
	return `${signed(now.passed - before.passed)} passed, ${signed(now.regressions - before.regressions)} regressions, ${signed(now.tokens - before.tokens)} tokens, ${signed(now.requests - before.requests)} requests, ${signed(now.delegations - before.delegations)} delegations, cost ${signed(cost)} USD, duration ${signed(now.elapsedMs - before.elapsedMs)} ms`;
}

function outcome(trial: Trial): string {
	return trial.regression ? `${trial.status} (regression)` : trial.status;
}

function pairedResults(run: BenchmarkRun): string[] {
	const lines = ["Task | Pi | Lyra"];
	let piOnly = 0;
	let lyraOnly = 0;
	for (const { id } of tasksForSuite(run.suite)) {
		// Each task has exactly one trial per arm; execution order may alternate.
		const pi = run.trials.find((trial) => trial.task === id && trial.arm === "pi")!;
		const lyra = run.trials.find((trial) => trial.task === id && trial.arm === "lyra")!;
		lines.push(`${id} | ${outcome(pi)} | ${outcome(lyra)}`);
		if (pi.status === "passed" && lyra.status !== "passed") piOnly++;
		if (lyra.status === "passed" && pi.status !== "passed") lyraOnly++;
	}
	lines.push(`Passed only by Pi: ${piOnly}; only by Lyra: ${lyraOnly}.`);
	return lines;
}

function recommendations(run: BenchmarkRun, previous?: BenchmarkRun): string[] {
	const recurring: string[] = [];
	const advice: string[] = [];
	for (const trial of run.trials) {
		const { arm, task, status, regression } = trial;
		if (status === "passed" && !regression) continue;
		const label = `${names[arm]} ${task}`;
		const prior = previous?.trials.find((entry) => entry.arm === arm && entry.task === task);
		if (status === "failed" && prior?.status === "failed") recurring.push(label);
		if (regression) advice.push(`${label}: add a test for existing behavior before retrying the fix.`);
		else if (status === "failed")
			advice.push(`${label}: reproduce the failing case in a focused test and rerun both arms.`);
		else if (status === "limit")
			advice.push(`${label}: narrow the work to one change and reserve budget for verification.`);
		else if (status === "error")
			advice.push(`${label}: check the runner and provider, then retry before judging correctness.`);
	}
	const lines = [`Recurring failures: ${recurring.join(", ") || "none"}.`];
	if (advice.length) lines.push("Suggested improvements (advisory only):", ...advice);
	return lines;
}
