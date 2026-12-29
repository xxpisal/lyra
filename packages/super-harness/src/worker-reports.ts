// A specialist's disposition is a review signal, never evidence that checks ran.
import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { redactSecrets } from "./secrets.ts";
import type { SubHarnessUsage } from "./types.ts";

export const MAX_COMPLETED_CHECKS = 6;
export const MAX_UNFINISHED_STEPS = 6;
const MAX_COMMAND_CHARS = 120;
const MAX_STEP_CHARS = 120;
const MAX_PARTIAL_NOTE_CHARS = 1500;

// Only recognize direct commands with simple arguments, not shell syntax or quoted prose.
const CHECK_COMMAND_RE =
	/^[ \t]*(?:vitest|jest|mocha|pytest|unittest|tsc|biome|eslint|ruff|mypy|flake8|pylint|phpunit|rspec|ctest|(?:npm|pnpm|yarn|bun)[ \t]+(?:run[ \t]+)?(?:test|check|lint|typecheck|type-check|build|verify)|cargo[ \t]+(?:test|check|clippy|build)|go[ \t]+(?:test|vet|build)|node[ \t]+--test|(?:\.\/)?test\.sh|make[ \t]+(?:test|check|lint|build))(?:[ \t]+[\w./:@=+-]+)*[ \t]*$/;

const checkHeading = "Check observations (tool results only; verification unconfirmed):";

export interface ContextPressure {
	/** Model identifier (`provider/id`) whose context window is measured. */
	model: string;
	/** Measured active prompt tokens from the last turn (`input + cacheRead + cacheWrite`), or `undefined` before measurement. */
	activePromptTokens: number | undefined;
	/** Model's configured context window in tokens. */
	contextWindow: number;
	/** Effective reserve tokens configured for this model. */
	reserveTokens: number;
	/** Percentage of `contextWindow` used by `activePromptTokens`, or `undefined` when unmeasured or window <= 0. */
	percent: number | undefined;
	/** Pressure level derived strictly from measured active prompt vs model window, never cumulative usage. */
	level: "unmeasured" | "low" | "elevated" | "high";
}

export interface CompletedCheckEvidence {
	tool: string;
	command: string;
	outcome: "exited" | "failed" | "unverified";
	exitCode?: number;
}

export interface UnfinishedStep {
	kind: "in_flight_tool" | "interrupted_tool" | "remaining_phase";
	label: string;
}

export interface WorkerStopReportInput {
	reason: string;
	turns: number;
	usage: SubHarnessUsage;
	contextPressure?: ContextPressure;
	completedTools: ReadonlyMap<string, number>;
	errors: number;
	unfinishedCount: number;
	completedChecks: readonly CompletedCheckEvidence[];
	unfinishedSteps: readonly UnfinishedStep[];
	partialNote?: string;
}

export function reviewVerdict(output: string): "approve" | "request_changes" | undefined {
	if (/verdict="request_changes"/.test(output)) return "request_changes";
	// The reviewer preset requires one leading review block; quoted examples and handoff notes cannot approve.
	const review =
		/^\s*<review verdict="approve">([\s\S]*?)<\/review>\s*(?:<handoff_note>[\s\S]*<\/handoff_note>\s*)?$/.exec(
			output,
		);
	if (!review?.[1].trim() || output.lastIndexOf("<review ") !== output.indexOf("<review ")) return undefined;
	return "approve";
}

/** Require explicit exit evidence. A worker's zero is still a report, not a project gate. */
export function verificationReport(output: string): "failed" | "blocked" | "unknown" | "reported" | "missing" {
	if (!output.trim()) return "missing";
	const text = output.replace(/\b(?:0|no)\s+(?:failed|failures?|errors?|blockers?)\b/gi, "");
	if (/\b(?:fail(?:ed|ures?|s|ing)?|errors?|request_changes|non[- ]?zero)\b/i.test(text)) return "failed";
	// Match the marker even when its value is unreadable: another check's zero cannot cover it.
	const exits =
		/\bexit(?:ed)?(?:\s+with)?(?:[ _-]*(?:code|status))?(?=\b|\d)(?:\s+(?:was|is))?["'`\s:=]*([+-]?\d+\b(?!\.\d|["'`\s]*(?:,|\/|and(?:\s*\/\s*or)?|or)["'`\s]*[+-]?\d))?/gi;
	let reported = false;
	let ambiguous = false;
	for (const match of text.matchAll(exits)) {
		if (match[1] === undefined) ambiguous = true;
		else if (Number(match[1]) !== 0) return "failed";
		else reported = true;
	}
	if (
		/\b(?:blocked|blockers?|skipped|unverified|unknown|incomplete|aborted|cancelled|timed out|not (?:run|executed|tested|verified)|budget[- ]?(?:limit|pressure|cap|exceeded|exhausted)|context[- ]?pressure)\b/i.test(
			text,
		)
	)
		return "blocked";
	return reported && !ambiguous ? "reported" : "unknown";
}

/** Return true if a shell command string runs a recognizable verification, lint, typecheck, test, or build check. */
export function isCheckCommand(command: string): boolean {
	return CHECK_COMMAND_RE.test(command);
}

/** Strip control characters, redact secrets, collapse whitespace, and bound text length. */
export function sanitizeBoundedText(text: string, maxChars: number): string {
	const cleaned = stripVTControlCharacters(text)
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return "";
	const redacted = redactSecrets(cleaned).text;
	if (redacted.length <= maxChars) return redacted;
	return `${redacted.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** Extract bounded, redacted check evidence from a completed check execution; never records interrupted runs. */
export function extractCheckEvidence(
	toolName: string,
	args: unknown,
	result: AgentToolResult<unknown> | undefined,
	isError: boolean,
	interrupted: boolean,
): CompletedCheckEvidence | undefined {
	if (interrupted) return undefined;
	if (toolName !== "bash" && toolName !== "powershell" && toolName !== "proof_test") return undefined;

	const rawCommand =
		readStringField(args, "command") ?? (toolName === "proof_test" ? readStringField(args, "name") : undefined);
	if (toolName !== "proof_test" && (!rawCommand || !isCheckCommand(rawCommand))) return undefined;

	const command = sanitizeBoundedText(rawCommand ?? toolName, MAX_COMMAND_CHARS) || toolName;
	// A non-error tool event alone does not establish a process exit. Never read status from stdout.
	const data = result?.structuredContent;
	const code = data && typeof data === "object" && "exit_code" in data ? data.exit_code : undefined;
	const exitCode = typeof code === "number" && Number.isSafeInteger(code) ? code : undefined;
	const failed = isError || result?.isError || (exitCode !== undefined && exitCode !== 0);
	return { tool: toolName, command, outcome: failed ? "failed" : exitCode === 0 ? "exited" : "unverified", exitCode };
}

/** Format a bounded, redacted description of an unfinished or interrupted tool call without exporting read payloads. */
export function describeUnfinishedTool(toolName: string, args: unknown): string {
	if (toolName === "bash" || toolName === "powershell") {
		const command = readStringField(args, "command");
		if (command) return sanitizeBoundedText(`${toolName}: ${command}`, MAX_STEP_CHARS);
	}
	return sanitizeBoundedText(toolName, MAX_STEP_CHARS) || "tool";
}

/** Format measured model-specific context pressure separately from cumulative usage. */
export function formatContextPressure(pressure: ContextPressure): string {
	if (pressure.level === "unmeasured") {
		return pressure.contextWindow > 0
			? `unmeasured (active prompt 0/${pressure.contextWindow} tokens, model=${pressure.model})`
			: `unmeasured (model=${pressure.model})`;
	}
	return `${pressure.level} (active prompt ${pressure.activePromptTokens}/${pressure.contextWindow} tokens, ${pressure.percent}%, model=${pressure.model})`;
}

/** Format cumulative token, cache, and USD usage separately from active context pressure. */
export function formatCumulativeUsage(usage: SubHarnessUsage): string {
	return (
		`${usage.totalTokens} tokens (input=${usage.input}, output=${usage.output}, ` +
		`cache reads=${usage.cacheRead}, cache writes=${usage.cacheWrite}), cost=$${usage.cost}`
	);
}

/** Format a single completed check evidence line. */
export function formatCompletedCheck(check: CompletedCheckEvidence): string {
	const status = check.exitCode !== undefined ? `${check.outcome} (exit ${check.exitCode})` : check.outcome;
	return `[${status}] ${check.tool}: ${check.command}`;
}

/** Build a structured, bounded, redacted stop report separating context pressure, cumulative usage, and task progress. */
export function formatWorkerStopReport(input: WorkerStopReportInput): string {
	const tools = Array.from(input.completedTools, ([name, count]) => `${name}=${count}`).join(", ");
	const lines = [`Incomplete (${input.reason}): ${input.turns} turns.`];
	if (input.contextPressure) {
		lines.push(`Context pressure: ${formatContextPressure(input.contextPressure)}.`);
	}
	lines.push(`Cumulative usage: ${formatCumulativeUsage(input.usage)}.`);
	lines.push(
		`Task progress: observed non-error tool results: ${tools || "none"}; errors=${input.errors}, unfinished=${input.unfinishedCount}.`,
	);
	if (input.completedChecks.length > 0) {
		lines.push(checkHeading);
		for (const check of input.completedChecks.slice(-MAX_COMPLETED_CHECKS)) {
			lines.push(`- ${formatCompletedCheck(check)}`);
		}
	}
	if (input.unfinishedSteps.length > 0) {
		lines.push("Unfinished steps:");
		for (const step of input.unfinishedSteps.slice(-MAX_UNFINISHED_STEPS)) {
			lines.push(`- ${sanitizeBoundedText(step.label, MAX_STEP_CHARS)}`);
		}
	}
	lines.push(
		"Unknown: current workspace state and verification. Inspect changes and check outstanding requirements before continuing.",
	);
	if (input.partialNote) {
		const safeNote = sanitizeBoundedText(input.partialNote, MAX_PARTIAL_NOTE_CHARS);
		if (safeNote) lines.push(`Unverified partial assistant note: ${safeNote}`);
	}
	return lines.join("\n");
}

/** Recover hints only from interrupted workers. Even their handoff text is not execution evidence. */
export function extractStopReportEvidence(details: unknown) {
	const observations: string[] = [];
	const unfinishedSteps: string[] = [];
	const report = { observations, unfinishedSteps, incomplete: false };
	if (
		!details ||
		typeof details !== "object" ||
		!("kind" in details) ||
		details.kind !== "completed" ||
		!("outcome" in details)
	)
		return report;
	const outcome = details.outcome;
	if (!outcome || typeof outcome !== "object") return report;
	function collect(worker: unknown) {
		if (
			!worker ||
			typeof worker !== "object" ||
			!("kind" in worker) ||
			(worker.kind !== "failed" && worker.kind !== "aborted")
		)
			return;
		report.incomplete = true;
		const note = readStringField(worker, "handoffNote");
		if (!note || !/^Incomplete \((?:budget limit|turn limit|interrupted)\): \d+ turns\.\n/.test(note)) return;
		let section: "checks" | "unfinished" | undefined;
		for (const line of note.split("\n", MAX_COMPLETED_CHECKS + MAX_UNFINISHED_STEPS + 7)) {
			if (line.startsWith("Unknown:") || line.startsWith("Unverified partial assistant note:")) break;
			if (line === checkHeading || line === "Completed checks (bounded, redacted; not full task proof):")
				section = "checks";
			else if (line === "Unfinished steps:") section = "unfinished";
			else if (!line.startsWith("- ")) section = undefined;
			else if (section === "checks") {
				// Drop reported verdicts and old stdout summaries.
				const match = /^- \[[^\]]+\] (bash|powershell|proof_test): (.+)$/.exec(line);
				if (!match) continue;
				const command = match[2].split(" — ", 1)[0];
				if (
					match[1] !== "proof_test" &&
					!isCheckCommand(command.replace(/\[REDACTED_SECRET:[\w-]+\]/g, "redacted").replace(/…$/, ""))
				)
					continue;
				observations.push(`${match[1]}: ${sanitizeBoundedText(command, MAX_COMMAND_CHARS)}`);
				if (observations.length > MAX_COMPLETED_CHECKS) observations.shift();
			} else if (section === "unfinished") {
				unfinishedSteps.push(sanitizeBoundedText(line.slice(2), MAX_STEP_CHARS));
				if (unfinishedSteps.length > MAX_UNFINISHED_STEPS) unfinishedSteps.shift();
			}
		}
	}
	for (const key of ["results", "surfaceResults", "patternResults"]) {
		const workers: unknown = (outcome as Record<string, unknown>)[key];
		if (Array.isArray(workers)) for (const worker of workers) collect(worker);
	}
	if ("judgeResult" in outcome) collect(outcome.judgeResult);
	return report;
}

function readStringField(value: unknown, key: string): string | undefined {
	if (!value || typeof value !== "object" || !(key in value)) return undefined;
	const field = (value as Record<string, unknown>)[key];
	return typeof field === "string" && field.trim() ? field : undefined;
}
