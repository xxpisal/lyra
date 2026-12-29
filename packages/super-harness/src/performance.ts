// Session-only sub-harness telemetry and opt-in routing advice.
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadHistory } from "./benchmark/history.ts";
import type { SubHarnessRunResult, SubHarnessSpec } from "./types.ts";

export interface Performance {
	adaptiveEnabled?(): boolean;
	record(result: SubHarnessRunResult, elapsedMs: number): void;
	guidance(prompt: string): string;
	select(spec: SubHarnessSpec, task: string, candidates: readonly Model<Api>[], baseline: Model<Api>): Model<Api>;
}

interface Sample {
	kind: SubHarnessRunResult["kind"];
	harness: string;
	model?: string;
	routine: boolean;
	ms: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tokens: number;
	cost: number;
	peak: number;
	repeats: number;
}

const windowSize = 128;
const usage = "/performance [adaptive on|off]";

/** Register a local dashboard. No prompts, outputs or errors are kept or replayed. */
export function registerPerformance(
	pi: ExtensionAPI,
	extras?: {
		budget: () => string;
		interventions: () => string;
		observe?: (id: string, triggered: boolean) => void;
	},
): Performance {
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
					...dashboard(samples),
					`Router context: ${percent == null ? "unknown" : `${percent.toFixed(1)}% used`}`,
					...(extras ? [extras.budget(), extras.interventions()] : []),
					benchmark(ctx.cwd),
				];
				ctx.ui.notify(lines.join("\n"), "info");
			}
		},
	});

	return {
		adaptiveEnabled: () => adaptive,
		record(result, elapsedMs) {
			const { usage, harnessId, model } = result;
			if (samples.length === windowSize) samples.shift();
			samples.push({
				kind: result.kind,
				harness: harnessId.length <= 128 ? harnessId : "",
				// A request replacement can mix usage within one chain attempt.
				model:
					model && model.length <= 385 && !result.mixedModels && (result.attempts ?? 1) === 1 ? model : undefined,
				routine: classify(result.task) === "routine",
				ms: measured(elapsedMs),
				input: measured(usage.input),
				output: measured(usage.output),
				cacheRead: measured(usage.cacheRead),
				cacheWrite: measured(usage.cacheWrite),
				tokens: measured(usage.totalTokens),
				cost: measured(usage.cost),
				peak: measured(usage.peakPromptTokens ?? 0),
				repeats: measured(usage.repeatedReads ?? 0),
			});
		},
		guidance(prompt) {
			if (!adaptive) return "";
			const request = prompt.trim();
			if (!request) return "";
			const plan = routePlan(request);
			const recent = Math.min(samples.length, 10);
			let failures = 0;
			let pressure = false;
			for (let i = samples.length - recent; i < samples.length; i++) {
				const sample = samples[i];
				if (sample.kind === "failed") failures++;
				if (sample.peak >= 32000 || sample.repeats > 0) pressure = true;
			}
			const advice: string[] = [];
			if (plan) {
				advice.push(
					`Adaptive advice: ${plan}`,
					"Honor explicit routes and pins. Risk or uncertainty overrides shortcuts. Keep required verification, review and security checks.",
				);
			}
			if (failures) {
				advice.push(
					`Recent failures (${failures}/${recent}): diagnose before retrying; narrow scope and verify independently.`,
				);
			}
			if (pressure) advice.push("Context pressure: reuse unchanged reads, target ranges and pass compact handoffs.");
			extras?.observe?.("routing-advice", Boolean(plan));
			extras?.observe?.("failure-nudge", failures > 0);
			extras?.observe?.("context-nudge", pressure);
			return advice.join(" ");
		},
		select(spec, task, candidates, baseline) {
			if (!adaptive || spec.model || spec.tier !== "fast" || !spec.id || !fast.test(baseline.id)) return baseline;
			if (classify(task) !== "routine") return baseline;
			const groups = Map.groupBy(
				samples.filter((s) => s.routine && s.harness === spec.id && s.kind !== "aborted"),
				(s) => s.model,
			);
			const base = evidence(groups.get(`${baseline.provider}/${baseline.id}`));
			if (!base) return baseline;
			let best = baseline;
			let bestMs = base.mean * 0.8;
			for (const model of candidates) {
				if (model.provider !== baseline.provider || model.id === baseline.id || !fast.test(model.id)) continue;
				if (!compatible(model, baseline)) continue;
				const score = evidence(groups.get(`${model.provider}/${model.id}`));
				if (!score || score.failed || score.mean >= bestMs || score.p90 > base.p90) continue;
				if (score.cost > base.cost || score.peak > base.peak || score.repeats > base.repeats) continue;
				best = model;
				bestMs = score.mean;
			}
			return best;
		},
	};
}

const maxPromptLength = 1024;
const explicitRoute =
	/^\/|@|\b(?:via|delegate|route to|harness|invoke_harness|run_swarm|agy|(?:ask|use|using) (?:the )?(?:coding|research|reviewer|security|verify|general|browser|statechart|triage))\b/i;
const highRisk =
	/\b(?:production|critical|deploy|concurrency|race|database|schemas?|apis?|persistent|data loss|destructive|risk|risky|audit|incident|privacy|access control)\b|sensitive|security|auth|migrat|architect|crypt|vulnerab|permission|secret|credential|password|key|token|env|bearer|cookie|passphrase|payment|billing/i;
const complex =
	/\b(?:complex(?:ity)?|across|multi[- ](?:step|file|module|service|surface)|cross[- ](?:cutting|service|module)|end[- ]to[- ]end|then|and (?:design|implement|refactor|review|verify|deploy))\b/i;

const mutation =
	/\b(?:add|append|apply|build|change|clean|clear|commit|copy|create|delete|disable|drop|edit|enable|erase|execute|fix|generate|implement|insert|install|merge|modify|move|overwrite|patch|publish|push|refactor|remove|rename|replace|reset|restore|revert|rewrite|rm|rotate|run|save|set|truncate|uninstall|update|upgrade|write)\b/i;

// Only routine lookups qualify for direct advice, model promotion or its supporting evidence.
function classify(task: string): "skip" | "coordinate" | "uncertain" | "routine" | "other" {
	if (task.length > maxPromptLength || explicitRoute.test(task)) return "skip";
	if (highRisk.test(task) || complex.test(task)) return "coordinate";
	if (/\b(?:uncertain|unknown|unclear|unsure|not sure|ambiguous)\b/i.test(task)) return "uncertain";
	if (
		task.length > 240 ||
		// Accept plain words and one optional terminator, not additional clauses or sentences.
		!/^(?:find|list|locate|look up|summari[sz]e|explain|what|where|read|show|describe) [a-z0-9 ]+[?.]?$/i.test(
			task.trim(),
		)
	) {
		return "other";
	}
	if (
		mutation.test(task) ||
		/\b(?:and|or|also|plus|but|before|after|while|next|ask|use|using|route|agent|difficult|hard|debug|review|design|performance)\b/i.test(
			task,
		)
	) {
		return "other";
	}
	return "routine";
}

const specialists: [RegExp, string][] = [
	[/^(?:implement|add|fix|debug|refactor|update|write|change)\b/i, "coding"],
	[/^(?:verify|run (?:the )?(?:(?:unit|integration) )?(?:tests?|build|lint|checks?)|test|build|lint)\b/i, "verify"],
	[/^review\b/i, "reviewer"],
	[/^(?:research|trace|investigate|explore|analy[sz]e|compare)\b/i, "research"],
];

function routePlan(prompt: string): string {
	if (prompt.length > maxPromptLength) return "";
	const task = prompt.replace(/^(?:please |(?:can|could) you )/i, "");
	switch (classify(task)) {
		case "skip":
			return "";
		case "coordinate":
			return "Coordinate specialists by dependency; parallelize only independent work. Pair durable edits with verify and reviewer; use read-only security for security risks.";
		case "uncertain":
			return "Resolve uncertainty before choosing a route; involve a specialist if needed.";
		case "routine":
			return /^(?:what|explain|describe|summari[sz]e)\b/i.test(task)
				? "Prefer a direct answer if evidence suffices, otherwise a focused lookup."
				: "Prefer direct tools for a focused lookup; stop once evidence suffices.";
		case "other": {
			const specialist = specialists.find(([pattern]) => pattern.test(task));
			return specialist
				? `Prefer one specialist (${specialist[1]}); batch related work into one scoped handoff.`
				: "";
		}
	}
}

function measured(value: number): number {
	return Number.isFinite(value) && value > 0 ? Math.min(value, Number.MAX_SAFE_INTEGER) : 0;
}

function dashboard(samples: Sample[]): string[] {
	const lines = [summary(samples), "Per-model operational profiles (single attempts only):"];
	for (const [model, runs] of Map.groupBy(samples, (s) => s.model)) {
		if (model) lines.push(`${model}: ${summary(runs)}`);
	}
	if (lines.length === 2) lines.push("No attributable runs.");
	return lines;
}

function metrics(samples: Sample[]) {
	let completed = 0,
		failed = 0,
		ms = 0,
		input = 0,
		output = 0,
		cacheRead = 0,
		cacheWrite = 0,
		tokens = 0,
		cost = 0,
		peak = 0,
		repeats = 0;
	for (const sample of samples) {
		if (sample.kind === "completed") completed++;
		if (sample.kind === "failed") failed++;
		ms += sample.ms;
		input += sample.input;
		output += sample.output;
		cacheRead += sample.cacheRead;
		cacheWrite += sample.cacheWrite;
		tokens += sample.tokens || sample.input + sample.output + sample.cacheRead + sample.cacheWrite;
		cost += sample.cost;
		peak = Math.max(peak, sample.peak);
		repeats += sample.repeats;
	}
	const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
	const percentile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1] ?? 0;
	return {
		completed,
		failed,
		mean: samples.length ? ms / samples.length : 0,
		p50: percentile(0.5),
		p90: percentile(0.9),
		input,
		output,
		cacheRead,
		cacheWrite,
		tokens,
		cost,
		peak,
		repeats,
	};
}

function summary(samples: Sample[]): string {
	const { completed, failed, mean, p50, p90, input, output, cacheRead, cacheWrite, tokens, cost, peak, repeats } =
		metrics(samples);
	const prompt = input + cacheRead + cacheWrite;
	const latency = (ms: number) => (samples.length ? `${Math.round(ms)} ms` : "n/a");
	return [
		`${completed}/${samples.length} completed, ${failed} failed, ${samples.length - completed - failed} aborted`,
		`Mean latency: ${latency(mean)} | P50 ${latency(p50)} | P90 ${latency(p90)} | ${tokens} tokens | cost $${cost.toFixed(6)}`,
		`Input ${input}, output ${output}, cache read ${cacheRead}, cache write ${cacheWrite} | cache share of prompt (reads): ${prompt ? `${((100 * cacheRead) / prompt).toFixed(1)}%` : "n/a"}`,
		`Sub-harness context: peak prompt ${peak} tokens, ${repeats} repeated reads`,
	].join("\n");
}

function benchmark(cwd: string): string {
	try {
		const run = loadHistory(cwd).at(-1);
		if (!run) return "No virtual benchmark recorded.";
		const efficiency: string[] = [];
		const scores = (["pi", "lyra"] as const).map((arm) => {
			const name = arm === "pi" ? "Pi" : "Lyra";
			const trials = run.trials.filter((trial) => trial.arm === arm);
			const passed = trials.filter((t) => t.status === "passed").length;
			const cost = trials.reduce((sum, t) => sum + t.cost, 0);
			const tokens = trials.reduce((sum, t) => sum + t.tokens, 0);
			const elapsed = trials.reduce((sum, t) => sum + t.elapsedMs, 0);
			efficiency.push(
				`${name}: ${tokens} tokens, ${elapsed} ms, cost $${cost.toFixed(6)}, cost per pass ${passed && cost ? `$${(cost / passed).toFixed(6)}` : "n/a"}`,
			);
			return `${name} ${passed}/${trials.length}`;
		});
		return [
			`Latest project virtual benchmark correctness (${run.date}, ${run.model}): ${scores.join(" vs ")} passed`,
			"Verified benchmark efficiency (includes unsuccessful trials):",
			...efficiency,
		].join("\n");
	} catch {
		return "Virtual benchmark history unavailable.";
	}
}

// Mirror runner.ts fast-tier eligibility; unrecognized requests keep their original model.
const fast = /(?:^|[-_./])(haiku|flash|mini|nano|lite)(?:$|[-_./])/i;

function compatible(model: Model<Api>, base: Model<Api>): boolean {
	return (
		model.api === base.api &&
		model.baseUrl === base.baseUrl &&
		(!base.reasoning || model.reasoning) &&
		model.contextWindow >= base.contextWindow &&
		model.maxTokens >= base.maxTokens &&
		base.input.every((input) => model.input.includes(input)) &&
		!model.cost.tiers?.length &&
		!base.cost.tiers?.length &&
		model.cost.input <= base.cost.input &&
		model.cost.output <= base.cost.output &&
		model.cost.cacheRead <= base.cost.cacheRead &&
		model.cost.cacheWrite <= base.cost.cacheWrite
	);
}

function evidence(samples: Sample[] | undefined) {
	if (!samples) return;
	const timed = samples.filter((s) => s.kind === "completed" && s.ms > 0);
	if (timed.length < 5) return;
	const { mean, p90, cost, peak, repeats } = metrics(timed);
	return {
		mean,
		p90,
		cost: cost / timed.length,
		peak,
		repeats: repeats / timed.length,
		failed: samples.some((s) => s.kind === "failed"),
	};
}
