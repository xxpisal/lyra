// Lyra Engineering Workflow registration, opt-in mode selection (/workflow), and risk-based guidance.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerAutopilot } from "./autopilot.ts";
import { ready, registerBoard } from "./board.ts";
import { createExecutor, execute, type NightshiftExecutorDeps } from "./execute.ts";
import { type NightshiftOptions, type RunTask, registerNightshift } from "./nightshift.ts";
import { registerPlanning } from "./planning.ts";
import { registerQuality } from "./quality.ts";
import { type Flow, load, save } from "./state.ts";

export type WorkflowMode = Flow["mode"];

export interface WorkflowRecommendation {
	mode: WorkflowMode;
	risk: "low" | "medium" | "high";
	reason: string;
	nextSteps: string[];
}

export interface RegisterFlowOptions {
	/** Session-level exclusivity and recovery checks for background missions. */
	canContinue?: (ctx: ExtensionCommandContext) => boolean;
	/** Typed extension dependencies for the isolated nightshift executor factory. */
	executorDeps?: NightshiftExecutorDeps;
	/** Explicit nightshift task runner override (takes precedence over `executorDeps` and standalone `execute`). */
	run?: RunTask;
	/** Optional session concurrency policy cap forwarded to `/nightshift`. */
	maxConcurrency?: NightshiftOptions["maxConcurrency"];
}

type ParsedWorkflowArgs =
	| { kind: "status" }
	| { kind: "help" }
	| { kind: "set"; mode: WorkflowMode }
	| { kind: "recommend"; hint: string }
	| { kind: "error"; message: string };

const WORKFLOW_USAGE = [
	"/workflow [status]               Show active mode, plan summary, and risk-based recommendation",
	"/workflow direct                 Opt into direct mode (default; small low-risk work)",
	"/workflow guided                 Opt into guided mode (/grill, /prd, /slice, /board, /tdd, /qa, /architect)",
	"/workflow autonomous             Opt into autonomous mode (unlocks confirmed /nightshift batches)",
	"/workflow recommend <task>       Get a risk-based mode recommendation without changing mode",
	"/workflow help                   Show workflow modes, rules, and connected commands",
].join("\n");

const HIGH_RISK_RE =
	/\b(auth|authentication|authorization|security|permission|secret|token|crypto|migration|schema|database|billing|payment|delete|production|deploy|breaking|concurrency|lock|sandbox|architecture|refactor|cross-package|multi-file)\b/i;
const MEDIUM_RISK_RE =
	/\b(feature|endpoint|api|command|workflow|state|integration|cli|ui|component|test suite|redesign|upgrade|investigate|service|pipeline)\b/i;
const BATCH_HINT_RE = /\b(nightshift|autonomous|batch|parallel slices|multiple slices|afk)\b/i;

/**
 * Register all Lyra Engineering Workflow commands:
 * `/workflow`, `/grill`, `/prd`, `/slice`, `/board`, `/tdd`, `/qa`, `/architect`, and `/nightshift`.
 */
export function registerFlow(pi: ExtensionAPI, options: RegisterFlowOptions = {}): void {
	const run: RunTask = options.run ?? (options.executorDeps ? createExecutor(options.executorDeps) : execute);
	const nightshiftOptions: NightshiftOptions | undefined =
		options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : undefined;

	registerPlanning(pi);
	registerBoard(pi);
	registerQuality(pi);
	registerNightshift(pi, run, nightshiftOptions);
	registerAutopilot(pi, options);

	pi.registerCommand("workflow", {
		description: "Select opt-in workflow mode (direct | guided | autonomous) or view status and risk guidance",
		async handler(args, ctx) {
			handleWorkflow(pi, args.trim(), ctx);
		},
	});
}

/**
 * Compute a deterministic risk-based workflow mode recommendation.
 * Advisory only: never changes mode, approves a plan, or grants execution authority.
 */
export function recommendWorkflowMode(flow: Flow, taskHint?: string): WorkflowRecommendation {
	const active = !flow.archived;
	const afkTasks = active ? flow.tasks.filter((task) => task.mode === "afk") : [];
	const humanTasks = active ? flow.tasks.filter((task) => task.mode === "human") : [];
	const readyTasks = active ? ready(flow, flow.tasks.length) : [];
	const hint = taskHint?.trim() ?? "";

	if (active && flow.tasks.some((task) => task.status === "running")) {
		return {
			mode: flow.mode,
			risk: "high",
			reason:
				"Wait for running tasks. Only if all workers have stopped, use /board reconcile to block orphaned tasks.",
			nextSteps: ["/board status"],
		};
	}

	if (hint) {
		if (HIGH_RISK_RE.test(hint)) {
			if (BATCH_HINT_RE.test(hint) && active && flow.approved && readyTasks.length >= 2) {
				return {
					mode: "autonomous",
					risk: "high",
					reason:
						"High-risk scope with an already approved plan and multiple ready AFK slices; run bounded confirmed batches only.",
					nextSteps: ["/workflow autonomous", "/nightshift preview", "/nightshift run"],
				};
			}
			return {
				mode: "guided",
				risk: "high",
				reason:
					"High-risk or high-pain scope benefits from explicit human alignment, scoped PRD, vertical slices, and quality gates.",
				nextSteps: ["/workflow guided", "/grill <topic>", "/prd", "/slice", "/architect", "/qa"],
			};
		}

		if (MEDIUM_RISK_RE.test(hint) || BATCH_HINT_RE.test(hint)) {
			if (BATCH_HINT_RE.test(hint) && active && flow.approved && readyTasks.length >= 2) {
				return {
					mode: "autonomous",
					risk: "medium",
					reason:
						"Approved plan already has multiple independent AFK slices ready for bounded `/nightshift` execution.",
					nextSteps: ["/workflow autonomous", "/nightshift preview", "/nightshift run"],
				};
			}
			return {
				mode: "guided",
				risk: "medium",
				reason:
					"Multi-step feature or integration work benefits from repo-grounded alignment, slicing, and observed verification.",
				nextSteps: ["/workflow guided", "/grill <topic>", "/prd", "/slice", "/board", "/tdd", "/qa"],
			};
		}

		return {
			mode: "direct",
			risk: "low",
			reason: "Small, clear, low-risk work fits direct mode without upfront planning ceremony.",
			nextSteps: ["Work directly in chat", "/tdd <target> (optional)", "/qa checklist (optional)"],
		};
	}

	if (!active || (!flow.brief && !flow.prd && flow.tasks.length === 0)) {
		return {
			mode: "direct",
			risk: "low",
			reason: "No active multi-slice plan. Use direct for small low-risk edits, or opt into guided with /grill.",
			nextSteps: ["Work directly in chat", "/workflow guided + /grill <topic> for larger or unclear changes"],
		};
	}

	if (flow.approved && (readyTasks.length >= 2 || (afkTasks.length >= 2 && humanTasks.length === 0))) {
		return {
			mode: "autonomous",
			risk: flow.tasks.length > 3 ? "high" : "medium",
			reason: `Active approved plan has ${afkTasks.length} AFK slice(s) (${readyTasks.length} ready now) eligible for bounded /nightshift batches.`,
			nextSteps: ["/workflow autonomous", "/nightshift preview", "/nightshift run [1-8]", "/board status"],
		};
	}

	if (afkTasks.length >= 2 && !flow.approved) {
		return {
			mode: "guided",
			risk: "medium",
			reason: `Active plan has ${afkTasks.length} AFK slice(s) awaiting review and approval before autonomous batches.`,
			nextSteps: ["/board status", "/board approve", "/workflow autonomous", "/nightshift preview"],
		};
	}

	return {
		mode: "guided",
		risk: "medium",
		reason: "Active brief/PRD or human-in-the-loop slices fit guided mode with explicit review and quality commands.",
		nextSteps: ["/grill status", "/prd", "/slice", "/board status", "/tdd", "/qa", "/architect"],
	};
}

function handleWorkflow(pi: ExtensionAPI, arg: string, ctx: ExtensionCommandContext): void {
	const parsed = parseWorkflowArgs(arg);
	switch (parsed.kind) {
		case "help":
			ctx.ui.notify(formatWorkflowHelp(), "info");
			return;
		case "error":
			ctx.ui.notify(`${parsed.message}\n${WORKFLOW_USAGE}`, "warning");
			return;
		case "status":
			ctx.ui.notify(formatWorkflowStatus(load(ctx)), "info");
			return;
		case "recommend": {
			const flow = load(ctx);
			const rec = recommendWorkflowMode(flow, parsed.hint);
			ctx.ui.notify(formatRecommendationOnly(flow.mode, parsed.hint, rec), "info");
			return;
		}
		case "set":
			handleModeSwitch(pi, parsed.mode, ctx);
			return;
	}
}

function handleModeSwitch(pi: ExtensionAPI, mode: WorkflowMode, ctx: ExtensionCommandContext): void {
	const flow = load(ctx);
	const busy = runningWorkReason(ctx, flow);
	if (busy) {
		ctx.ui.notify(busy, "warning");
		return;
	}

	if (flow.mode === mode) {
		ctx.ui.notify(
			[
				`Workflow mode is already "${mode}" (opt-in; grants no automatic execution authority).`,
				"Mandatory Lyra guardrails, budgets, and verification rules remain active.",
				`Next: ${modeCommands(mode).join(" | ")}`,
			].join("\n"),
			"info",
		);
		return;
	}

	const next: Flow = { ...flow, mode };
	try {
		save(pi, next);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`Failed to save workflow mode: ${message}`, "warning");
		return;
	}

	ctx.ui.notify(
		[
			`Workflow mode set to "${mode}" (opt-in; grants no automatic execution authority or plan approval).`,
			"Mandatory Lyra guardrails, budgets, and verification rules remain active.",
			`Next: ${modeCommands(mode).join(" | ")}`,
		].join("\n"),
		"info",
	);
}

function parseWorkflowArgs(raw: string): ParsedWorkflowArgs {
	if (!raw) return { kind: "status" };
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw);
	if (!match) return { kind: "status" };

	const first = match[1].toLowerCase();
	const rest = (match[2] ?? "").trim();

	if (first === "status" || first === "show") {
		return rest
			? { kind: "error", message: `Unexpected argument "${rest}" for /workflow ${first}.` }
			: { kind: "status" };
	}
	if (first === "help" || first === "-h" || first === "--help") {
		return rest ? { kind: "error", message: `Unexpected argument "${rest}" for /workflow help.` } : { kind: "help" };
	}
	if (first === "direct" || first === "guided" || first === "autonomous") {
		return rest
			? { kind: "error", message: `Unexpected argument "${rest}" for /workflow ${first}.` }
			: { kind: "set", mode: first };
	}
	if (first === "recommend" || first === "risk") {
		return rest
			? { kind: "recommend", hint: rest }
			: { kind: "error", message: "Provide a task or risk description: /workflow recommend <task>" };
	}
	return { kind: "error", message: `Unknown /workflow argument "${raw}".` };
}

function runningWorkReason(ctx: ExtensionCommandContext, flow: Flow): string | undefined {
	if (!ctx.isIdle() || ctx.hasPendingMessages()) {
		return "Wait for the active turn and pending messages to finish before changing /workflow mode.";
	}
	if (!flow.archived) {
		const running = flow.tasks.filter((task) => task.status === "running");
		if (running.length > 0) {
			return `Cannot change /workflow mode while task(s) are running: ${running.map((task) => task.id).join(", ")}.`;
		}
	}
	return undefined;
}

function formatWorkflowStatus(flow: Flow): string {
	const rec = recommendWorkflowMode(flow);
	const approval = flow.archived
		? "archived (excluded)"
		: flow.approved
			? "approved (plan only, no execution authority)"
			: "unapproved";
	const readyCount = flow.archived ? 0 : ready(flow, flow.tasks.length).length;
	const lines = [
		`Lyra Workflow | mode: ${flow.mode} (opt-in; no auto authority) | plan: ${approval}`,
		"Mandatory rules: permission gates, quality gates, budgets, and verification remain active in all modes.",
	];

	if (flow.archived) {
		lines.push("Active plan: none (previous plan is archived and excluded).");
	} else {
		const briefLabel = flow.brief ? truncate(flow.brief, 100) : "not set";
		const prdLabel = flow.prd ? `${flow.prd.length} chars` : "not set";
		lines.push(`Plan: brief=${briefLabel} | prd=${prdLabel} | tasks=${flow.tasks.length} | ready AFK=${readyCount}`);
		if (flow.tasks.length > 0) {
			const counts = countStatuses(flow);
			lines.push(
				`Tasks: todo=${counts.todo}, running=${counts.running}, review=${counts.review}, done=${counts.done}, blocked=${counts.blocked}`,
			);
		}
	}

	lines.push(
		"",
		`Recommendation (advisory only; does not change mode): ${rec.mode} [risk: ${rec.risk}]`,
		`Reason: ${rec.reason}`,
		`Suggested next: ${rec.nextSteps.join(" | ")}`,
		`Commands: ${modeCommands(flow.mode).join(" | ")}`,
	);
	return lines.join("\n");
}

function formatRecommendationOnly(currentMode: WorkflowMode, hint: string, rec: WorkflowRecommendation): string {
	return [
		`Workflow recommendation for "${truncate(hint, 120)}" (advisory only; current mode remains "${currentMode}", no auto authority):`,
		`Recommended mode: ${rec.mode} [risk: ${rec.risk}]`,
		`Reason: ${rec.reason}`,
		`Suggested next: ${rec.nextSteps.join(" | ")}`,
	].join("\n");
}

function formatWorkflowHelp(): string {
	return [
		"Lyra Engineering Workflow (opt-in modes; mandatory guardrails and verification always apply):",
		WORKFLOW_USAGE,
		"",
		"Modes (no automatic mode switching and no automatic execution authority):",
		"- direct (default): low-risk lookups and small 1-2 file changes without upfront ceremony.",
		"- guided: medium/high-risk or unclear work using /grill -> /prd -> /slice -> /board plus /tdd, /qa, /architect.",
		"- autonomous: approved multi-slice AFK plans using explicit per-batch /nightshift preview and /nightshift run [1-8].",
		"",
		"Connected commands:",
		"- Planning: /grill, /prd, /slice",
		"- Board: /board [status|show|approve|archive|reconcile|accept|done|review|block|reopen|evidence|qa]",
		"- Quality: /tdd, /qa [checklist], /architect (read-only)",
		"- Background: /autopilot on [goal], /autopilot preview, /autopilot run [1-8], /mission, /ghost status",
		"- Execution: /nightshift [preview|run] [1-8] (requires autonomous mode, /board approve, confirmation, and sandbox)",
	].join("\n");
}

function modeCommands(mode: WorkflowMode): string[] {
	switch (mode) {
		case "direct":
			return ["/workflow status", "/tdd", "/qa checklist", "/architect", "/workflow guided"];
		case "guided":
			return ["/grill", "/prd", "/slice", "/board", "/tdd", "/qa", "/architect"];
		case "autonomous":
			return ["/board status", "/board approve", "/nightshift preview", "/nightshift run [1-8]"];
	}
}

function countStatuses(flow: Flow): Record<Flow["tasks"][number]["status"], number> {
	const counts = { todo: 0, running: 0, review: 0, done: 0, blocked: 0 };
	for (const task of flow.tasks) {
		counts[task.status] += 1;
	}
	return counts;
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}
