// Run paired trials with one shared budget for each arm and its delegates.
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runAgent } from "./agent.ts";
import { createWorkspace, tasksForSuite } from "./tasks.ts";
import type { Arm, BenchmarkRun, BenchmarkSuite, BenchmarkTask, Trial } from "./types.ts";

export const BENCHMARK_LIMITS = { requests: 12, tokens: 50_000, elapsedMs: 120_000 } as const;

export interface BenchmarkOptions {
	suite?: BenchmarkSuite;
	model: Model<Api>;
	thinking: ThinkingLevel;
	modelRegistry: Pick<ExtensionContext["modelRegistry"], "streamSimple">;
	routerPrompt: (base: string) => string;
	signal: AbortSignal;
	onUsage: (usage: Usage) => void;
	withinBudget: () => boolean;
}

export interface TrialControl {
	signal: AbortSignal;
	beforeRequest(): void;
	usage(usage: Usage): void;
	delegate(): void;
}

/** Return only complete pairs; cancellation and session exhaustion stop the run. */
export async function runBenchmark(options: BenchmarkOptions): Promise<BenchmarkRun> {
	const run: BenchmarkRun = {
		suite: options.suite ?? "engineering-v1",
		model: `${options.model.provider}/${options.model.id}`,
		thinking: options.thinking,
		date: new Date().toISOString(),
		trials: [],
	};
	for (const [index, task] of tasksForSuite(run.suite).entries()) {
		const order: Arm[] = index % 2 === 0 ? ["pi", "lyra"] : ["lyra", "pi"];
		for (const arm of order) {
			options.signal.throwIfAborted();
			run.trials.push(await runTrial(task, arm, options));
		}
	}
	options.signal.throwIfAborted();
	return run;
}

class BudgetExceeded extends Error {}

async function runTrial(task: BenchmarkTask, arm: Arm, options: BenchmarkOptions): Promise<Trial> {
	const trial: Trial = {
		arm,
		task: task.id,
		status: "error",
		regression: false,
		tokens: 0,
		cost: 0,
		elapsedMs: 0,
		requests: 0,
		delegations: 0,
	};
	const start = Date.now();
	const limit = new AbortController();
	const signal = AbortSignal.any([options.signal, limit.signal]);
	const timer = setTimeout(() => limit.abort(), BENCHMARK_LIMITS.elapsedMs);
	function checkLimit() {
		if (trial.tokens >= BENCHMARK_LIMITS.tokens || Date.now() - start >= BENCHMARK_LIMITS.elapsedMs) {
			limit.abort();
		}
		signal.throwIfAborted();
	}
	const control: TrialControl = {
		signal,
		beforeRequest() {
			// The last allowed request can finish; only the next attempt exceeds the cap.
			if (trial.requests >= BENCHMARK_LIMITS.requests) limit.abort();
			checkLimit();
			if (!options.withinBudget()) throw new BudgetExceeded("Session budget cap reached during benchmark.");
			trial.requests++;
		},
		usage(usage) {
			trial.tokens += usage.totalTokens;
			trial.cost += usage.cost.total;
			// Even cancelled and over-limit responses can carry billable usage.
			options.onUsage(usage);
			checkLimit();
		},
		delegate() {
			checkLimit();
			trial.delegations++;
		},
	};
	try {
		const workspace = createWorkspace(task);
		await runAgent(task.prompt, arm, workspace.tools, options, control);
		checkLimit();
		const result = await workspace.grade(signal);
		checkLimit();
		trial.status = result.passed ? "passed" : "failed";
		trial.regression = result.regression;
	} catch (error) {
		if (error instanceof BudgetExceeded) throw error;
		options.signal.throwIfAborted();
		trial.status = limit.signal.aborted ? "limit" : "error";
	} finally {
		clearTimeout(timer);
		trial.elapsedMs = Date.now() - start;
	}
	return trial;
}
