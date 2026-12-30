// Deterministic Smart Intent Router (/go <goal>): classifies risk & scope and proposes 1 clear workflow.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { load } from "./flow/state.ts";
import { redactSecrets } from "./secrets.ts";

export type IntentMode = "direct" | "scoped-worker" | "speculative-best-of-n" | "isolated-mission";
export type IntentRisk = "low" | "medium" | "high";

export interface IntentContext {
	hasApprovedBoard?: boolean;
	readyAfkTasks?: number;
	hasSandbox?: boolean;
}

export interface IntentPlan {
	goal: string;
	mode: IntentMode;
	risk: IntentRisk;
	recommendedCommand: string;
	guardrails: string[];
	rationale: string;
}

const HIGH_RISK_RE =
	/\b(auth|oauth|billing|payment|stripe|migration|schema|drop\s+table|security|crypto|secret|deploy|publish|delete)\b/i;
const MULTI_STEP_RE =
	/\b(refactor|rewrite|migrate|architecture|across|all\s+packages|end[- ]to[- ]end|multi[- ]file|feature|epic|mission)\b/i;
const HARD_BUG_RE = /\b(race\s+condition|deadlock|flaky|intermittent|memory\s+leak|hard\s+bug|subtle|concurrency)\b/i;
const READONLY_RE = /^(explain|what|why|how|where|find|show|list|summarize|audit|review)\b/i;

/** Deterministically classify a plain-English goal into the best Lyra execution mode and risk tier. */
export function classifyIntent(rawGoal: string, context: IntentContext = {}): IntentPlan {
	const goal = redactSecrets(rawGoal).text.trim().slice(0, 400);
	const highRisk = HIGH_RISK_RE.test(goal);
	const multiStep = MULTI_STEP_RE.test(goal);
	const hardBug = HARD_BUG_RE.test(goal);
	const readOnly = READONLY_RE.test(goal);

	const risk: IntentRisk = highRisk ? "high" : multiStep || hardBug ? "medium" : "low";
	const guardrails = ["2-gate contracts", "secret redaction", "pinned routing"];

	if (readOnly && !multiStep) {
		return {
			goal,
			mode: "direct",
			risk: "low",
			recommendedCommand: goal,
			guardrails: ["read-only inspection", "secret redaction"],
			rationale: "Read-only question; answer directly with inspect tools without worker overhead.",
		};
	}

	if ((context.hasApprovedBoard && (context.readyAfkTasks ?? 0) > 1) || (multiStep && context.hasSandbox)) {
		guardrails.push("isolated worktree", "worktreeFingerprint", "human acceptance");
		return {
			goal,
			mode: "isolated-mission",
			risk,
			recommendedCommand: context.hasApprovedBoard ? "/autopilot preview" : `/prd ${goal}`,
			guardrails,
			rationale: context.hasApprovedBoard
				? `Approved board has ${context.readyAfkTasks} ready AFK tasks; preview bounded isolated waves.`
				: "Multi-file/architectural goal; scope a PRD and slices before isolated execution.",
		};
	}

	if (hardBug || highRisk) {
		guardrails.push("independent verify+review", "human confirmation");
		return {
			goal,
			mode: hardBug ? "speculative-best-of-n" : "scoped-worker",
			risk,
			recommendedCommand: `/high-trust ${goal}`,
			guardrails,
			rationale: highRisk
				? "High blast-radius domain detected (auth/billing/security/migration); use verified high-trust flow."
				: "Subtle or concurrent bug; use isolated verification and independent review.",
		};
	}

	guardrails.push("independent verify");
	return {
		goal,
		mode: "scoped-worker",
		risk,
		recommendedCommand: `/phased ${goal}`,
		guardrails,
		rationale: "Focused engineering change; scout, implement, and verify in a bounded phased run.",
	};
}

/** Render an IntentPlan as a concise, scannable preflight summary. */
export function formatIntentPlan(plan: IntentPlan): string {
	return [
		`Smart Intent Plan`,
		`Mode: ${plan.mode} | Risk: ${plan.risk}`,
		`Why: ${plan.rationale}`,
		`Guardrails: ${plan.guardrails.join(", ")}`,
		`Next command: ${plan.recommendedCommand}`,
	].join("\n");
}

/** Register `/go <goal>` — classifies plain-English intent and prefills the recommended command for review. */
export function registerIntentRouter(pi: ExtensionAPI, hasSandbox?: () => boolean): void {
	pi.registerCommand("go", {
		description: "Classify a plain-English goal and prefill the best Lyra workflow (/go <goal>)",
		async handler(args, ctx) {
			const goal = args.trim();
			if (!goal) {
				ctx.ui.notify("Usage: /go <plain-English goal>", "warning");
				return;
			}
			const flow = load(ctx);
			const readyAfkTasks = flow.tasks.filter((t) => t.mode === "afk" && t.status === "todo").length;
			const plan = classifyIntent(goal, {
				hasApprovedBoard: flow.approved && !flow.archived,
				readyAfkTasks,
				hasSandbox: hasSandbox?.() ?? false,
			});
			ctx.ui.notify(formatIntentPlan(plan), "info");
			if (ctx.hasUI && ctx.mode === "tui") {
				ctx.ui.setEditorText(plan.recommendedCommand);
			}
		},
	});
}
