// Plan the next native request without spending another turn on a summary.
import {
	type Api,
	hasApi,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	clampMaxTokensToContext,
	MIN_ANSWER_TOKENS,
	thinkingBudgetForLevel,
} from "@earendil-works/pi-ai/api/simple-options";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { SubHarnessUsage } from "./types.ts";
import {
	type CompletedCheckEvidence,
	type ContextPressure,
	describeUnfinishedTool,
	extractCheckEvidence,
	formatWorkerStopReport,
	MAX_COMPLETED_CHECKS,
	MAX_UNFINISHED_STEPS,
	type UnfinishedStep,
} from "./worker-reports.ts";

export interface WorkerBudget {
	maxTotalTokens: number;
	maxCostUsd: number;
}

/** Treat reported totals and disjoint usage buckets as alternative counts, never additive. */
export function billedTokens(usage: Usage): number {
	return Math.max(usage.totalTokens, usage.input + usage.cacheRead + usage.cacheWrite + usage.output);
}

/** Keep room for a handoff on the last likely affordable turn. Cached prefixes count on every request. */
export function underPressure(remaining: WorkerBudget, last: Usage | undefined): boolean {
	return !!last && (remaining.maxTotalTokens <= 2 * billedTokens(last) || remaining.maxCostUsd <= 2 * last.cost.total);
}

/** Bound primary output separately from fallback eligibility, which still requires its full allowance. */
export function planRequest(
	model: Model<Api>,
	inputEstimate: number,
	outputLimit: number,
	remaining: WorkerBudget,
	last: Usage | undefined,
) {
	const input = Math.max(inputEstimate, last ? last.input + last.cacheRead + last.cacheWrite : 0);
	const rates = [model.cost, ...(model.cost.tiers ?? [])];
	let output = remaining.maxTotalTokens - input;
	let cost = 0;
	let error: string | undefined;
	if (output < 1) error = `Token budget pressure: estimated next prompt (${input} tokens) leaves no output allowance`;
	for (const rate of rates) {
		const promptCost = (input * Math.max(rate.input, rate.cacheRead, rate.cacheWrite)) / 1e6;
		cost = Math.max(cost, promptCost + (outputLimit * rate.output) / 1e6);
		const available = remaining.maxCostUsd - Math.max(promptCost, last ? last.cost.total - last.cost.output : 0);
		const affordable = rate.output > 0 ? Math.floor((available * 1e6) / rate.output) : Infinity;
		if (available < 0 || affordable < 1)
			error ??= "Cost budget pressure: estimated next request exceeds remaining USD";
		output = Math.min(output, affordable);
	}
	// Before any measured usage, a character estimate alone cannot disqualify a positive first-turn cap.
	return { input, cost, output: error ? 1 : Math.min(outputLimit, Math.floor(output)), error: last && error };
}

/** Translate a reserved wire ceiling to the provider's pre-adjustment maxTokens, without reducing thinking. */
export function fitProviderOutput(
	model: Model<Api>,
	context: TranscriptContext,
	request: SimpleStreamOptions,
	ceiling: number,
): { kind: "ready"; maxTokens: number } | { kind: "blocked"; error: string } {
	if (
		hasApi(model, "openai-responses") ||
		hasApi(model, "openai-codex-responses") ||
		hasApi(model, "azure-openai-responses")
	) {
		// Pi resolves auth after admission. Direct OpenAI Responses omits max_output_tokens
		// for ChatGPT sign-in, so only an explicit API key rules that out here.
		const mayOmitLimit =
			model.compat?.supportsMaxOutputTokens === false ||
			(hasApi(model, "openai-responses") &&
				model.provider === "openai" &&
				model.baseUrl === "https://api.openai.com/v1" &&
				!request.apiKey?.startsWith("sk-"));
		if (ceiling < 16 || (mayOmitLimit && ceiling < model.maxTokens)) {
			return { kind: "blocked", error: "Budget pressure: provider cannot enforce the output allowance" };
		}
	}
	if (!request.reasoning) return { kind: "ready", maxTokens: ceiling };
	const expands = addsThinkingBudget(model);
	const shared =
		hasApi(model, "openai-completions") &&
		(model.compat?.thinkingTokenBudgetField || model.compat?.supportsThinkingTokenBudget);
	if (!expands && !shared) return { kind: "ready", maxTokens: ceiling };

	const thinking = thinkingBudgetForLevel(request.reasoning, request.thinkingBudgets);
	const room = clampMaxTokensToContext(model, context, Math.min(ceiling, model.maxTokens));
	if (room < thinking + MIN_ANSWER_TOKENS) {
		return {
			kind: "blocked",
			error: `Budget pressure: cannot fit ${request.reasoning} reasoning (${thinking} tokens) and ${MIN_ANSWER_TOKENS} answer tokens`,
		};
	}
	return { kind: "ready", maxTokens: expands && ceiling < model.maxTokens ? ceiling - thinking : ceiling };
}

function addsThinkingBudget(model: Model<Api>): boolean {
	if (hasApi(model, "anthropic-messages")) return !model.compat?.forceAdaptiveThinking;
	if (!hasApi(model, "bedrock-converse-stream")) return false;
	// Mirror Bedrock's private Claude and adaptive-effort checks, including named inference profiles.
	if (!/anthropic[./]claude/i.test(model.id) && !/claude/i.test(model.name)) return false;
	return ![model.id, model.name].some((value) =>
		/(?:opus-4-[678]|sonnet-4-6|(?:opus|sonnet|haiku|fable)-5)/i.test(value.replace(/[\s_.:]+/g, "-")),
	);
}

/** Measure active prompt pressure strictly against the model context window, never cumulative usage. */
export function measureContextPressure(
	model: Pick<Model<Api>, "provider" | "id" | "contextWindow">,
	last: Usage | undefined,
	reserveTokens = 0,
): ContextPressure {
	const modelId = `${model.provider}/${model.id}`;
	const contextWindow = Math.max(0, model.contextWindow);
	const reserve = Math.max(0, reserveTokens);
	if (!last) {
		return {
			model: modelId,
			activePromptTokens: undefined,
			contextWindow,
			reserveTokens: reserve,
			percent: undefined,
			level: "unmeasured",
		};
	}
	const activePromptTokens = last.input + last.cacheRead + last.cacheWrite;
	if (contextWindow <= 0) {
		return {
			model: modelId,
			activePromptTokens,
			contextWindow,
			reserveTokens: reserve,
			percent: undefined,
			level: "unmeasured",
		};
	}
	const percent = Math.round((activePromptTokens / contextWindow) * 100);
	const compactionThreshold = Math.max(0, contextWindow - reserve);
	const level: ContextPressure["level"] =
		(activePromptTokens > 0 && activePromptTokens >= compactionThreshold) || percent >= 85
			? "high"
			: percent >= 60
				? "elevated"
				: "low";
	return {
		model: modelId,
		activePromptTokens,
		contextWindow,
		reserveTokens: reserve,
		percent,
		level,
	};
}

/** Report execution events, not claims about file state, test success or untrusted tool content. */
export class WorkerProgress {
	private readonly results = new Map<string, number>();
	private readonly inFlight = new Map<string, { tool: string; args: unknown }>();
	private readonly checks: CompletedCheckEvidence[] = [];
	private readonly interruptedSteps: UnfinishedStep[] = [];
	private started = 0;
	private ended = 0;
	private interrupted = 0;
	private errors = 0;

	start(toolCallId?: string, tool?: string, args?: unknown): void {
		this.started++;
		if (toolCallId && tool) {
			this.inFlight.set(toolCallId, { tool, args });
		}
	}

	end(
		tool: string,
		failed: boolean,
		options?: {
			toolCallId?: string;
			args?: unknown;
			result?: AgentToolResult<unknown>;
			interrupted?: boolean;
		},
	): void {
		this.ended++;
		const active = options?.toolCallId ? this.inFlight.get(options.toolCallId) : undefined;
		if (options?.toolCallId) this.inFlight.delete(options.toolCallId);
		const args = options?.args ?? active?.args;
		const interrupted = options?.interrupted === true;
		if (failed) this.errors++;
		else if (!interrupted) this.results.set(tool, (this.results.get(tool) ?? 0) + 1);

		if (interrupted) {
			this.interrupted++;
			this.interruptedSteps.push({
				kind: "interrupted_tool",
				label: `interrupted ${describeUnfinishedTool(tool, args)}`,
			});
			if (this.interruptedSteps.length > MAX_UNFINISHED_STEPS) this.interruptedSteps.shift();
			return;
		}
		const check = extractCheckEvidence(tool, args, options?.result, failed, false);
		if (check) {
			this.checks.push(check);
			if (this.checks.length > MAX_COMPLETED_CHECKS) this.checks.shift();
		}
	}

	handoff(
		reason: string,
		turns: number,
		usage: SubHarnessUsage,
		note: string,
		options?: {
			contextPressure?: ContextPressure;
			remainingSteps?: readonly UnfinishedStep[];
		},
	): string {
		const unfinishedSteps: UnfinishedStep[] = [...this.interruptedSteps];
		for (const { tool, args } of this.inFlight.values()) {
			unfinishedSteps.push({
				kind: "in_flight_tool",
				label: `in-flight ${describeUnfinishedTool(tool, args)}`,
			});
		}
		if (options?.remainingSteps?.length) {
			unfinishedSteps.push(...options.remainingSteps);
		}
		return formatWorkerStopReport({
			reason,
			turns,
			usage,
			contextPressure: options?.contextPressure,
			completedTools: this.results,
			errors: this.errors,
			unfinishedCount: Math.max(0, this.started - this.ended) + this.interrupted,
			completedChecks: this.checks,
			unfinishedSteps,
			partialNote: note,
		});
	}
}
