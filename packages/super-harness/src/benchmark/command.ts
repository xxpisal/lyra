// Keep offline benchmark reports separate from the confirmed, paid comparison.
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ContainerCleanupError } from "./container.ts";
import { loadHistory, saveRun } from "./history.ts";
import { compareInstalled } from "./installed.ts";
import { formatHistory, formatReport } from "./report.ts";
import { BENCHMARK_LIMITS, runBenchmark } from "./runner.ts";
import { tasksForSuite } from "./tasks.ts";
import type { BenchmarkSuite } from "./types.ts";

export interface BenchmarkHooks {
	routerPrompt: (base: string) => string;
	busy: () => boolean;
	setBusy: (value: boolean) => void;
	remaining: () => number;
	remainingTokens?(): number;
	charge: (usage: Usage) => void;
}

const scope = "Controlled Pi-style baseline vs restricted Lyra replay, not stock installs.";
const help =
	"/benchmark compare [50] | installed [50] [claude] (paid, require confirmation; claude adds Claude Code) | history [50] | report [50] | cancel. Default: 10 tasks; append 50 for the expanded suite.";

/** Register the paired comparison and project-local benchmark reports. */
export function registerBenchmark(pi: ExtensionAPI, hooks: BenchmarkHooks): void {
	let active: AbortController | undefined;
	pi.on("session_shutdown", () => active?.abort());
	pi.registerCommand("benchmark", {
		description: "Show offline results or confirm a paid replay or installed CLI benchmark",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/);
			const withClaude = parts[0] === "installed" && parts.at(-1) === "claude";
			if (withClaude) parts.pop();
			const [mode, size, extra] = parts;
			if (extra || (size && (size !== "50" || mode === "cancel"))) {
				ctx.ui.notify(`Usage: ${help}`, "warning");
				return;
			}
			const suite = size === "50" ? "engineering-50-v1" : "engineering-v1";
			if (mode === "cancel") {
				if (active) active.abort();
				else ctx.ui.notify("No benchmark in progress.", "info");
				return;
			}
			try {
				if (mode === "compare" || mode === "installed") {
					await compare(ctx, mode, suite, withClaude ? "trio" : "pair");
					return;
				}
				if (mode && mode !== "history" && mode !== "report") {
					ctx.ui.notify(`Usage: ${help}`, "warning");
					return;
				}
				const history = loadHistory(ctx.cwd, suite);
				const latest = history.at(-1);
				const report = latest && mode !== "history" ? formatReport(latest, history) : formatHistory(history);
				ctx.ui.notify(`${mode ? "" : `${help}\n`}${scope}\n${report}`, "info");
			} catch (error) {
				ctx.ui.notify(`/benchmark failed: ${error instanceof Error ? error.message : error}`, "error");
			}
		},
	});

	function remainingTokens() {
		return hooks.remainingTokens?.() ?? Infinity;
	}

	async function compare(
		ctx: ExtensionContext,
		mode: "compare" | "installed",
		suite: BenchmarkSuite,
		lineup: "pair" | "trio",
	) {
		if (!ctx.hasUI) {
			ctx.ui.notify("Benchmark comparison requires interactive confirmation.", "warning");
			return;
		}
		const model = ctx.model;
		if (!model) {
			ctx.ui.notify(`Select a model before running /benchmark ${mode}.`, "warning");
			return;
		}
		if (active || hooks.busy()) {
			ctx.ui.notify("An evaluation or benchmark is already in progress.", "warning");
			return;
		}
		const remaining = hooks.remaining();
		const tokenBudget = remainingTokens();
		if (!(remaining > 0 && tokenBudget > 0)) {
			ctx.ui.notify("Session budget cap reached. Check /budget before benchmarking.", "warning");
			return;
		}
		if (mode === "installed" && (remaining !== Infinity || tokenBudget !== Infinity)) {
			ctx.ui.notify(
				"Installed CLI costs and tokens are unknown. Cannot enforce a finite session budget.",
				"warning",
			);
			return;
		}
		const thinking = pi.getThinkingLevel();
		const tasks = tasksForSuite(suite);
		const arms = tasks.length * 2;
		const { requests, tokens, elapsedMs } = BENCHMARK_LIMITS;
		const budget = Number.isFinite(remaining) ? `$${remaining.toFixed(6)} remaining` : "no cost cap";
		const tokenLimit = Number.isFinite(tokenBudget) ? `${tokenBudget} tokens remaining` : "no token cap";
		const controller = new AbortController();
		const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
		if (signal.aborted) return;
		active = controller;
		hooks.setBusy(true);
		let cost = 0;
		try {
			if (mode === "installed") {
				await compareInstalled(
					ctx,
					{ provider: model.provider, model: model.id, thinking },
					signal,
					suite,
					() => hooks.remaining() === Infinity && remainingTokens() === Infinity,
					lineup,
				);
				return;
			}
			const history = loadHistory(ctx.cwd, suite);
			const confirmed = await ctx.ui.confirm(
				"Run paid benchmark comparison?",
				[
					scope,
					`${suite}: Send ${tasks.length} fixed tasks in virtual workspaces to ${model.provider}/${model.id} (thinking: ${thinking})?`,
					`${arms} arms, up to ${arms * requests} requests total. Per arm including delegates: ${requests} requests, ${tokens} tokens, ${elapsedMs / 1000} seconds.`,
					`Listed USD per million tokens: $${model.cost.input} input, $${model.cost.output} output. Actual cost varies.`,
					`Session budget: ${budget}, ${tokenLimit}. Checked before each request; a request can exceed the budget and the last response can exceed the token threshold.`,
					"Use /benchmark cancel to stop. Usage already incurred is still charged. Only complete runs are saved.",
				].join("\n"),
				{ signal },
			);
			if (!confirmed || signal.aborted) return;
			const run = await runBenchmark({
				suite,
				model,
				thinking,
				modelRegistry: ctx.modelRegistry,
				routerPrompt: hooks.routerPrompt,
				signal,
				withinBudget: () => hooks.remaining() > 0 && remainingTokens() > 0,
				onUsage(usage) {
					cost += usage.cost.total;
					hooks.charge(usage);
				},
			});
			saveRun(ctx.cwd, run);
			ctx.ui.notify(`${scope}\n${formatReport(run, [...history, run])}`, "info");
		} catch (error) {
			const failure = error instanceof Error ? error.message : "Benchmark failed.";
			const cleanup = error instanceof ContainerCleanupError;
			const reason = signal.aborted
				? cleanup
					? `Benchmark cancelled, but cleanup failed: ${failure}`
					: "Benchmark cancelled."
				: failure;
			const billing = mode === "installed" ? "Installed CLI cost unknown." : `Reported cost: $${cost.toFixed(6)}.`;
			ctx.ui.notify(`${reason} ${billing}`, signal.aborted && !cleanup ? "warning" : "error");
		} finally {
			active = undefined;
			hooks.setBusy(false);
		}
	}
}
