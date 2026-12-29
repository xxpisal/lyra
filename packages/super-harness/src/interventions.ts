// Session-only exposure counts for temporary behavioral shims, separate from saved evaluation evidence.
import { CODING_SUITE, CODING_TASKS } from "./coding-evaluation.ts";
import { type EvaluationRun, planImprovement } from "./evaluation.ts";

type Model = NonNullable<EvaluationRun["model"]>;
type Task = (typeof CODING_TASKS)[number];

type Counts = { opportunities: number; firings: number };
type Reminder = Counts & { key: string; recent: ReturnType<typeof evidence> };

// Only optional guidance belongs here, never policy, permissions or safety checks.
const codingPurposes: Record<string, string> = {
	algorithm: "Check empty inputs and boundary values.",
	debugging: "Verify duplicate and reordered inputs.",
	refactoring: "Preserve existing behavior with tests.",
	architecture: "Check dependency direction and import cycles.",
	testing: "Confirm regression tests catch the original defect.",
};
const codingShims = CODING_TASKS.map((task) => ({ id: `coding-${task.key}`, purpose: codingPurposes[task.key], task }));
const shims = [
	{ id: "routing-advice", purpose: "Match the route to request complexity." },
	{ id: "failure-nudge", purpose: "Diagnose recent failures before retrying." },
	{ id: "context-nudge", purpose: "Reduce repeated reads and context pressure." },
	...codingShims,
];

const modelLimit = 8;
const evidenceLimit = 8;
const recoveryThreshold = 3;

/** Count known shims across the session and keep graded reminder evidence for recent models. */
export function createInterventions() {
	const models: { provider: string; id: string; reminders: Reminder[] }[] = [];
	const totals = new Map(shims.map(({ id, purpose }) => [id, { purpose, opportunities: 0, firings: 0 }]));

	function observe(id: string, triggered: boolean): void {
		const counts = totals.get(id);
		if (counts) count(counts, triggered);
	}

	return {
		observe,
		reset(): void {
			models.length = 0;
			for (const counts of totals.values()) {
				counts.opportunities = 0;
				counts.firings = 0;
			}
		},
		report(): string {
			const lines = ["Temporary behavioral shims (session; coding opportunities are eligible reminders):"];
			for (const [id, { purpose, opportunities, firings }] of totals) {
				lines.push(`${id}: opportunities ${opportunities}, firings ${firings} | ${purpose}`);
			}
			lines.push(
				"Review manually using comparable outcomes with and without each shim. Low activity is not proof of recovery. No automatic changes.",
				`Coding reminders: session counts for the last ${modelLimit} models; clean tasks in up to ${evidenceLimit} recent ${CODING_SUITE} evaluations at last use.`,
			);
			if (!models.length) lines.push("No coding evidence yet. Run /evaluate coding.");
			for (const { provider, id, reminders } of models) {
				lines.push(`${provider}/${id}:`);
				for (const { key, opportunities: eligible, firings: injected, recent } of reminders) {
					const { clean, graded, streak, recovered } = recent;
					const grades = graded ? `clean ${clean}/${graded}, ${streak} consecutive` : "no graded tasks";
					const advice = recovered ? " | consider retirement after recovery" : "";
					lines.push(
						`${key}: eligible ${eligible}, injected ${injected}, deferred ${eligible - injected} | ${grades}${advice}`,
					);
				}
			}
			if (models.length) lines.push("Whole-task misses excluded. Recovery does not establish causation.");
			return lines.join("\n");
		},
		reminders(
			history: readonly EvaluationRun[],
			model: Model,
			prompt: string | undefined,
			adaptive: boolean,
		): string {
			const { provider, id } = model;
			const runs = history.filter(
				(run) => run.suite === CODING_SUITE && run.model?.provider === provider && run.model.id === id,
			);
			const index = models.findIndex((entry) => entry.provider === provider && entry.id === id);
			if (index === -1 && !runs.length) return "";
			const previous = index === -1 ? undefined : models.splice(index, 1)[0];
			// planImprovement shares formatCodingReminders' selector and also identifies its injected checks.
			const plan = planImprovement(adaptive ? relevantRuns(runs, prompt) : runs, model);
			const recent = runs.slice(-evidenceLimit);
			const reminders = codingShims.map(({ task, id: shimId }, i) => {
				const reminder = {
					key: task.key,
					opportunities: previous?.reminders[i].opportunities ?? 0,
					firings: previous?.reminders[i].firings ?? 0,
					recent: evidence(task, recent),
				};
				if (!reminder.recent.eligible) return reminder;
				const injected = plan.kind === "ready" && task.checks.some(({ id }) => plan.targets.includes(id));
				observe(shimId, injected);
				count(reminder, injected);
				return reminder;
			});
			if (models.length === modelLimit) models.shift();
			models.push({ provider, id, reminders });
			return plan.kind === "ready" ? plan.guidance : "";
		},
	};
}

function count(counts: Counts, triggered: boolean): void {
	if (counts.opportunities === Number.MAX_SAFE_INTEGER) return;
	counts.opportunities++;
	if (triggered) counts.firings++;
}

const topics: Record<string, RegExp> = {
	algorithm: /\b(?:algorithms?|implement|compute|calculate|sort|merge|intervals?|edge cases?|boundary|empty input)\b/i,
	debugging: /\b(?:debug(?:ging)?|bugs?|fix(?:ing)?|diagnose|troubleshoot|crash(?:es)?|duplicates?|retries)\b/i,
	refactoring: /\b(?:refactor(?:ing)?|simplify|restructure|clean up|rewrite|extract)\b/i,
	architecture: /\b(?:architectur(?:e|al)|design|dependenc(?:y|ies)|imports?|cycles?|modules?)\b/i,
	testing: /\b(?:tests?|testing|coverage|regressions?|specs?|verify|verification)\b/i,
};

// Filter before ranking so an unrelated top-three task cannot crowd out a relevant one.
function relevantRuns(runs: EvaluationRun[], prompt: string | undefined): EvaluationRun[] {
	if (!prompt) return [];
	const relevant = new Set<string>();
	for (const { key, checks } of CODING_TASKS) {
		if (!topics[key]?.test(prompt)) continue;
		for (const { id } of checks) relevant.add(id);
	}
	return runs.map((run) => ({ ...run, failed: run.failed.filter((id) => relevant.has(id)) }));
}

// A recovery needs a repeated partial failure of the same check followed by clean task grades.
// Re-reading history on another turn must never count as another grade.
function evidence(task: Task, runs: EvaluationRun[]) {
	let graded = 0;
	let clean = 0;
	let streak = 0;
	let recurring = false;
	let previous: string[] = [];
	for (const { failed } of runs) {
		const misses = task.checks.filter(({ id }) => failed.includes(id)).map(({ id }) => id);
		if (misses.length === task.checks.length) {
			// A missing section breaks both streaks without demonstrating a specific weakness.
			streak = 0;
			recurring = false;
			previous = [];
			continue;
		}
		graded++;
		if (!misses.length) {
			clean++;
			streak++;
		} else {
			streak = 0;
			recurring = misses.some((id) => previous.includes(id));
		}
		previous = misses;
	}
	return {
		clean,
		graded,
		streak,
		eligible: recurring && streak === 0,
		recovered: recurring && streak >= recoveryThreshold,
	};
}
