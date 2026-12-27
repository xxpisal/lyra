// Session-only sub-harness telemetry and opt-in routing advice.
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadHistory } from "./benchmark/history.ts";
import type { SubHarnessRunResult, SubHarnessSpec } from "./types.ts";

export interface Performance {
	record(result: SubHarnessRunResult, elapsedMs: number): void;
	guidance(prompt: string): string;
	select(spec: SubHarnessSpec, task: string, candidates: readonly Model<Api>[], baseline: Model<Api>): Model<Api>;
}

interface Sample {
	kind: SubHarnessRunResult["kind"];
	harness: string;
	model?: string;
	ms: number;
	tokens: number;
	cost: number;
	peak: number;
	repeats: number;
}

const windowSize = 128;
const usage = "/performance [adaptive on|off]";

/** Register a local dashboard. No prompts, outputs or errors are kept or replayed. */
export function registerPerformance(pi: ExtensionAPI): Performance {
	const samples: Sample[] = [];
	let adaptive = false;
	pi.on("session_start", () => {
		samples.length = 0;
		adaptive = false;
	});
	pi.registerCommand("performance", {
		description: `Session performance and optional adaptive routing: ${usage}`,
		handler: async (args, ctx) => {
			const mode = args.trim();
			if (mode === "adaptive on" || mode === "adaptive off") {
				adaptive = mode === "adaptive on";
				ctx.ui.notify(`Session ${mode}`, "info");
			} else if (mode) {
				ctx.ui.notify(`Usage: ${usage}`, "warning");
			} else {
				const percent = ctx.getContextUsage()?.percent;
				const lines = [
					`Session (last ${windowSize} runs) | adaptive ${adaptive ? "on" : "off"} | ${usage}`,
					"Completion is not correctness.",
					summary(samples),
					`Router context: ${percent == null ? "unknown" : `${percent.toFixed(1)}% used`}`,
					benchmark(ctx.cwd),
				];
				ctx.ui.notify(lines.join("\n"), "info");
			}
		},
	});

	return {
		record(result, elapsedMs) {
			const { usage, harnessId, model } = result;
			if (samples.length === windowSize) samples.shift();
			samples.push({
				kind: result.kind,
				harness: harnessId.length <= 128 ? harnessId : "",
				// Retries aggregate usage across potentially different models.
				model:
					model && model.length <= 385 && (result.attempts ?? 1) === 1 && routine(result.task) ? model : undefined,
				ms: measured(elapsedMs),
				tokens: measured(usage.totalTokens),
				cost: measured(usage.cost),
				peak: measured(usage.peakPromptTokens ?? 0),
				repeats: measured(usage.repeatedReads ?? 0),
			});
		},
		guidance(prompt) {
			if (!adaptive) return "";
			const advice = [
				routine(prompt)
					? "Routine request: prefer a direct answer or focused lookup if sufficient."
					: "Potentially complex request: involve a matching specialist for risky or uncertain work and verify the result.",
				"Honor explicit routes and prioritize correctness over speed.",
			];
			const recent = samples.slice(-10);
			const failures = recent.filter((s) => s.kind === "failed").length;
			if (failures)
				advice.push(
					`${failures} failures in ${recent.length} recent runs: diagnose before retrying; narrow the task and verify independently.`,
				);
			if (recent.some((s) => s.peak >= 32000 || s.repeats > 0)) {
				advice.push("Context pressure: reuse read results, request targeted ranges and pass compact handoffs.");
			} else advice.push("Keep context focused on relevant files and evidence.");
			return advice.join(" ");
		},
		select(spec, task, candidates, baseline) {
			if (!adaptive || spec.tier !== "fast" || !spec.id || !fast.test(baseline.id) || !routine(task))
				return baseline;
			const scores = evidence(samples, spec.id);
			const base = scores.get(`${baseline.provider}/${baseline.id}`);
			if (!base || base.runs < 5 || !base.completed) return baseline;
			let best = baseline;
			let bestMs = (base.ms / base.completed) * 0.8;
			for (const model of candidates) {
				if (model.provider !== baseline.provider || model.id === baseline.id || !fast.test(model.id)) continue;
				const score = scores.get(`${model.provider}/${model.id}`);
				if (!score || score.runs < 5 || score.completed !== score.runs) continue;
				const ms = score.ms / score.completed;
				if (ms >= bestMs || score.cost / score.completed > base.cost / base.completed) continue;
				if (!compatible(model, baseline)) continue;
				best = model;
				bestMs = ms;
			}
			return best;
		},
	};
}

function measured(value: number): number {
	return Number.isFinite(value) && value > 0 ? Math.min(value, Number.MAX_SAFE_INTEGER) : 0;
}

function summary(samples: Sample[]): string {
	let completed = 0,
		failed = 0,
		ms = 0,
		tokens = 0,
		cost = 0,
		peak = 0,
		repeats = 0;
	for (const sample of samples) {
		if (sample.kind === "completed") completed++;
		if (sample.kind === "failed") failed++;
		ms += sample.ms;
		tokens += sample.tokens;
		cost += sample.cost;
		peak = Math.max(peak, sample.peak);
		repeats += sample.repeats;
	}
	return [
		`${completed}/${samples.length} completed, ${failed} failed, ${samples.length - completed - failed} aborted`,
		`Mean latency: ${samples.length ? `${Math.round(ms / samples.length)} ms` : "n/a"} | ${tokens} tokens | cost $${cost.toFixed(6)}`,
		`Sub-harness context: peak prompt ${peak} tokens, ${repeats} repeated reads`,
	].join("\n");
}

function benchmark(cwd: string): string {
	try {
		const run = loadHistory(cwd).at(-1);
		if (!run) return "No virtual benchmark recorded.";
		const scores = (["pi", "lyra"] as const).map((arm) => {
			const trials = run.trials.filter((trial) => trial.arm === arm);
			return `${arm === "pi" ? "Pi" : "Lyra"} ${trials.filter((trial) => trial.status === "passed").length}/${trials.length}`;
		});
		return `Latest project virtual benchmark correctness (${run.date}, ${run.model}): ${scores.join(" vs ")} passed`;
	} catch {
		return "Virtual benchmark history unavailable.";
	}
}

// Mirror runner.ts fast-tier eligibility; unrecognized requests keep their original model.
const fast = /(?:^|[-_./])(haiku|flash|mini|nano|lite)(?:$|[-_./])/i;

function routine(text: string): boolean {
	return (
		text.length <= 240 &&
		/^(?:find|list|locate|look up|summari[sz]e|explain|what|where|read|show|describe)\b/i.test(text.trim()) &&
		!/[\n;]|\b(?:and|then|complex|difficult|hard|debug|fix|implement|change|review|audit|design|production|critical|deploy|refactor|concurrency|race|performance|database)\b|security|auth|migrat|architect|crypt|vulnerab|permission/i.test(
			text,
		)
	);
}

function compatible(model: Model<Api>, base: Model<Api>): boolean {
	return (
		model.api === base.api &&
		(!base.reasoning || model.reasoning) &&
		model.contextWindow >= base.contextWindow &&
		model.maxTokens >= base.maxTokens &&
		base.input.every((input) => model.input.includes(input)) &&
		model.cost.input <= base.cost.input &&
		model.cost.output <= base.cost.output &&
		model.cost.cacheRead <= base.cost.cacheRead &&
		model.cost.cacheWrite <= base.cost.cacheWrite
	);
}

function evidence(samples: Sample[], harness: string) {
	const scores = new Map<string, { runs: number; completed: number; ms: number; cost: number }>();
	for (const s of samples) {
		if (!s.model || s.harness !== harness || s.kind === "aborted" || !s.ms) continue;
		const score = scores.get(s.model) ?? { runs: 0, completed: 0, ms: 0, cost: 0 };
		score.runs++;
		if (s.kind === "completed") {
			score.completed++;
			score.ms += s.ms;
			score.cost += s.cost;
		}
		scores.set(s.model, score);
	}
	return scores;
}
