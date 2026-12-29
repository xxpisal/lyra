// Quality workflow commands (/tdd, /qa, /architect) for Lyra.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	type DetectedVerifyCommand,
	detectProjectVerification,
	formatDetectedVerifyForPrompt,
} from "../verify-detect.ts";
import { type Flow, load, type Task } from "./state.ts";

type QaLevel = {
	id: "lint" | "types" | "tests" | "integration" | "runtime" | "human acceptance";
	label: string;
	description: string;
};

type TaskResolution =
	| { kind: "none"; focus: string }
	| { kind: "matched"; task: Task; focus: string }
	| { kind: "inferred"; task: Task; focus: string };

const QA_LEVELS: readonly QaLevel[] = [
	{ id: "lint", label: "lint", description: "Formatting, linter rules, and static checks" },
	{ id: "types", label: "types", description: "Typechecking and compiler checks" },
	{ id: "tests", label: "tests", description: "Focused unit and behavioral tests" },
	{ id: "integration", label: "integration", description: "Cross-module, build, and end-to-end integration checks" },
	{ id: "runtime", label: "runtime", description: "Live execution, CLI, or runtime behavior checks" },
	{
		id: "human acceptance",
		label: "human acceptance",
		description: "Explicit human review of scope, UX, and acceptance criteria (never self-attested)",
	},
];

const HELP_RE = /^(?:help|-h|--help)$/i;
const CHECKLIST_RE = /^(?:checklist|status|report)(?:\s+([\s\S]*))?$/i;

const TDD_USAGE = "/tdd <target | taskId> [notes] | /tdd | /tdd help";
const QA_USAGE = "/qa [taskId | notes] | /qa checklist [taskId] | /qa help";
const ARCHITECT_USAGE = "/architect <module/area | taskId> [focus] | /architect | /architect help";

const ACTIVE_TASK_PRIORITY: Record<Task["status"], number> = {
	running: 0,
	review: 1,
	blocked: 2,
	todo: 3,
	done: 4,
};

/** Register /tdd, /qa, and /architect quality commands on the Pi extension API. */
export function registerQuality(pi: ExtensionAPI): void {
	pi.registerCommand("tdd", {
		description: "Behavioral red -> green -> refactor TDD workflow with observed proof",
		async handler(args, ctx) {
			handleTdd(pi, args.trim(), ctx);
		},
	});

	pi.registerCommand("qa", {
		description: "Interactive 6-level QA checklist and evidence-based verification report with /board feedback",
		async handler(args, ctx) {
			handleQa(pi, args.trim(), ctx);
		},
	});

	pi.registerCommand("architect", {
		description: "Targeted read-only deep module investigation with dependency and coverage evidence",
		async handler(args, ctx) {
			handleArchitect(pi, args.trim(), ctx);
		},
	});
}

function handleTdd(pi: ExtensionAPI, arg: string, ctx: ExtensionCommandContext): void {
	if (HELP_RE.test(arg)) {
		ctx.ui.notify(
			[
				`Lyra /tdd usage: ${TDD_USAGE}`,
				"Behavioral TDD loop: Red (expected failure) -> Green (minimal pass) -> Refactor (stay green), with observed command proof.",
			].join("\n"),
			"info",
		);
		return;
	}

	const busy = busyReason(ctx, "tdd");
	if (busy) {
		ctx.ui.notify(busy, "warning");
		return;
	}

	const rawFlow = load(ctx);
	const flow = activeFlow(rawFlow);
	const resolution = resolveTaskContext(flow, arg);

	if (resolution.kind === "none" && !resolution.focus) {
		const prefix = rawFlow.archived ? "Previous plan is archived and excluded. " : "";
		ctx.ui.notify(`${prefix}Specify a target behavior, file, or active task ID.\nUsage: ${TDD_USAGE}`, "warning");
		return;
	}

	const detected = detectProjectVerification(ctx.cwd);
	pi.sendUserMessage(buildTddPrompt(flow, resolution, detected));
}

function handleQa(pi: ExtensionAPI, arg: string, ctx: ExtensionCommandContext): void {
	if (HELP_RE.test(arg)) {
		ctx.ui.notify(
			[
				`Lyra /qa usage: ${QA_USAGE}`,
				`Levels: ${QA_LEVELS.map((level) => level.label).join(", ")}`,
				"Statuses: pass (observed evidence), fail (observed failure), unverified (not run or awaiting human sign-off).",
				"Feedback to /board: /board evidence <id> <text>, /board qa <parentId> <title>, /board block <id> <reason>, /board accept <id> [evidence].",
			].join("\n"),
			"info",
		);
		return;
	}

	const checklistMatch = CHECKLIST_RE.exec(arg);
	if (checklistMatch) {
		const taskArg = (checklistMatch[1] ?? "").trim();
		const rawFlow = load(ctx);
		const detected = detectProjectVerification(ctx.cwd);
		if (taskArg) {
			if (rawFlow.archived) {
				ctx.ui.notify(
					`Previous plan is archived and excluded; task "${taskArg}" is not in an active plan.\nUsage: ${QA_USAGE}`,
					"warning",
				);
				return;
			}
			const task = rawFlow.tasks.find((item) => item.id === taskArg);
			if (!task) {
				ctx.ui.notify(`Task "${taskArg}" not found in active plan.`, "warning");
				return;
			}
			ctx.ui.notify(formatQaChecklistReport(rawFlow, task, detected, false), "info");
			return;
		}
		const flow = activeFlow(rawFlow);
		ctx.ui.notify(formatQaChecklistReport(flow, undefined, detected, rawFlow.archived), "info");
		return;
	}

	const busy = busyReason(ctx, "qa");
	if (busy) {
		ctx.ui.notify(busy, "warning");
		return;
	}

	const rawFlow = load(ctx);
	const flow = activeFlow(rawFlow);
	const resolution = resolveTaskContext(flow, arg);
	const detected = detectProjectVerification(ctx.cwd);
	pi.sendUserMessage(buildQaPrompt(flow, resolution, detected));
}

function handleArchitect(pi: ExtensionAPI, arg: string, ctx: ExtensionCommandContext): void {
	if (HELP_RE.test(arg)) {
		ctx.ui.notify(
			[
				`Lyra /architect usage: ${ARCHITECT_USAGE}`,
				"Targeted read-only deep module investigation with dependency and coverage evidence. No automatic edits.",
			].join("\n"),
			"info",
		);
		return;
	}

	const busy = busyReason(ctx, "architect");
	if (busy) {
		ctx.ui.notify(busy, "warning");
		return;
	}

	const rawFlow = load(ctx);
	const flow = activeFlow(rawFlow);
	const resolution = resolveTaskContext(flow, arg);

	if (resolution.kind === "none" && !resolution.focus && !flow.brief) {
		const prefix = rawFlow.archived ? "Previous plan is archived and excluded. " : "";
		ctx.ui.notify(
			`${prefix}Specify a target module, path, area, or active task ID.\nUsage: ${ARCHITECT_USAGE}`,
			"warning",
		);
		return;
	}

	pi.sendUserMessage(buildArchitectPrompt(flow, resolution));
}

function busyReason(ctx: ExtensionCommandContext, command: string): string | undefined {
	if (!ctx.isIdle() || ctx.hasPendingMessages()) {
		return `Wait for the active turn and pending messages to finish before running /${command}.`;
	}
	return undefined;
}

function activeFlow(flow: Flow): Flow {
	if (!flow.archived) return flow;
	return {
		mode: flow.mode,
		brief: "",
		prd: "",
		tasks: [],
		approved: false,
		archived: false,
	};
}

function resolveTaskContext(flow: Flow, arg: string): TaskResolution {
	if (arg) {
		const [first, rest] = splitFirstToken(arg);
		const matched = flow.tasks.find((task) => task.id === first);
		if (matched) {
			return { kind: "matched", task: matched, focus: rest };
		}
		return { kind: "none", focus: arg };
	}

	const activeTasks = flow.tasks.filter((task) => task.status !== "done");
	if (activeTasks.length === 0) {
		return { kind: "none", focus: "" };
	}
	let best = activeTasks[0];
	for (let i = 1; i < activeTasks.length; i++) {
		if (ACTIVE_TASK_PRIORITY[activeTasks[i].status] < ACTIVE_TASK_PRIORITY[best.status]) {
			best = activeTasks[i];
		}
	}
	return { kind: "inferred", task: best, focus: "" };
}

function buildTddPrompt(flow: Flow, resolution: TaskResolution, detected: readonly DetectedVerifyCommand[]): string {
	const lines = ["Lyra quality: /tdd behavioral red -> green -> refactor workflow."];
	appendContextLines(lines, flow, resolution);

	const verifyText = formatDetectedVerifyForPrompt(detected);
	if (verifyText) {
		lines.push("", "Detected project verification commands:", verifyText);
	}

	lines.push(
		"",
		"Instructions:",
		"1. Behavioral scope: target observable behavior, public contracts, and edge cases rather than private implementation details.",
		"2. Red (expected failure): write or update a focused behavioral test BEFORE changing production code. Run the targeted test command and observe it fail for the expected behavioral reason (not a syntax, import, or setup error). Record the exact command, exit code, and key failure line as observed Red proof.",
		"3. Green (minimal implementation): make the smallest clean production change needed to satisfy the test. Re-run the targeted test and observe it pass (exact command, exit code 0, pass summary). Never weaken, skip, or delete assertions to force green.",
		"4. Refactor (keep green): simplify and clean up structure without changing behavior. Re-run the targeted test and relevant checks to observe they remain green.",
		"5. Observed proof only: report exact commands, exit codes, and observed output for Red, Green, and post-Refactor checks. Never claim pass/fail from memory or self-attestation; mark any check not executed as `unverified`.",
	);

	if (resolution.kind !== "none") {
		lines.push(
			`6. Board handoff: when verified, suggest recording proof with \`/board evidence ${resolution.task.id} <observed proof>\`.`,
		);
	}

	lines.push(
		"",
		"Policy constraints:",
		"- Use existing workspace tools and active session policies; do not bypass permission gates.",
		"- Do not run git commit, git merge, git push, or invoke AGY.",
	);
	return lines.join("\n");
}

function buildQaPrompt(flow: Flow, resolution: TaskResolution, detected: readonly DetectedVerifyCommand[]): string {
	const lines = ["Lyra quality: /qa interactive 6-level verification checklist and report."];
	appendContextLines(lines, flow, resolution);

	const verifyText = formatDetectedVerifyForPrompt(detected);
	if (verifyText) {
		lines.push("", "Detected project verification commands:", verifyText);
	}

	lines.push(
		"",
		"Verification levels (report every level explicitly):",
		...QA_LEVELS.map((level, index) => `${index + 1}. ${level.label} — ${level.description}`),
		"",
		"Status rules (evidence, not self-attestation):",
		"- `pass`: backed by observed command output, exit code, or concrete observed behavior from this run.",
		"- `fail`: backed by observed failure output, exit code, or reproducible defect details.",
		"- `unverified`: not run, skipped, unavailable in this environment, or awaiting human sign-off. Never guess or self-attest `pass`.",
		"- `human acceptance` MUST remain `unverified` until the human explicitly confirms the acceptance criteria interactively.",
		"",
		"Interactive workflow:",
		"1. Run relevant checks for `lint`, `types`, `tests`, `integration`, and `runtime` using existing workspace tools and active policies.",
		"2. Present a structured 6-level report with columns/fields: level, status (`pass` | `fail` | `unverified`), and observed evidence (exact command + exit code + key output, or reason unverified).",
		"3. Walk the human through `human acceptance` criteria interactively and note any gaps or failures without silently editing files to hide issues.",
		"",
		"Feedback to /board:",
		...boardFeedbackLines(resolution.kind === "none" ? undefined : resolution.task),
		"",
		"Policy constraints:",
		"- Use existing workspace tools and active session policies; do not bypass permission gates.",
		"- Do not mutate board state silently, do not run git commit/merge/push, and do not invoke AGY.",
	);
	return lines.join("\n");
}

function buildArchitectPrompt(flow: Flow, resolution: TaskResolution): string {
	const lines = ["Lyra quality: /architect targeted read-only deep module investigation."];
	appendContextLines(lines, flow, resolution);

	lines.push(
		"",
		"Instructions:",
		"1. Targeted deep module investigation: inspect the target module, its public interface, hidden complexity, invariants, state ownership, and boundary cohesion (deep vs. shallow abstractions).",
		"2. Dependency evidence: trace actual inbound callers/importers, outbound imports/dependencies, boundary crossings, and coupling or cycles from real files in the repo (cite concrete `file:line` or symbol references; you may use read-only inspection tools).",
		"3. Coverage evidence: map the target module's public behaviors and edge cases to actual test files and test cases, clearly separating observed covered paths from uncovered or `unverified` gaps. Never claim coverage or passing tests by self-attestation.",
		"4. Recommendations: provide prioritized, concrete architectural recommendations tied directly to observed dependency and coverage evidence, including trade-offs, risks, and minimal next steps.",
		"",
		"Strict read-only constraints:",
		"- NO automatic edits: do not edit, create, or delete any files.",
		"- Do not run git commit, git merge, git push, or invoke AGY.",
		"- Use existing read-only workspace tools and active session policies.",
		"- Keep the human in control: present recommendations for review only; suggest `/grill`, `/prd`, `/slice`, or `/board` if the user wants to schedule follow-up work.",
	);
	return lines.join("\n");
}

function formatQaChecklistReport(
	flow: Flow,
	focusedTask: Task | undefined,
	detected: readonly DetectedVerifyCommand[],
	wasArchived: boolean,
): string {
	const lines = ["Lyra /qa 6-level checklist (unverified until observed evidence is recorded):"];
	if (wasArchived) {
		lines.push("Plan context: previous plan is archived and excluded.");
	} else if (focusedTask) {
		lines.push(formatTaskBlock(focusedTask));
	} else if (flow.tasks.length > 0) {
		const active = flow.tasks.filter((task) => task.status !== "done");
		const shown = active.length > 0 ? active : flow.tasks;
		lines.push("Active tasks:");
		for (const task of shown) {
			lines.push(formatTaskSummary(task));
		}
	} else {
		lines.push("Plan context: no active board tasks.");
	}

	lines.push("", "Levels:");
	for (const level of QA_LEVELS) {
		const commands = detectedCommandsForLevel(level.id, detected);
		const suffix = commands.length > 0 ? ` | detected: ${commands.join(", ")}` : "";
		lines.push(`- [unverified] ${level.label}: ${level.description}${suffix}`);
	}

	lines.push(
		"",
		"Statuses: pass (observed evidence) | fail (observed failure) | unverified (not run or awaiting human sign-off; no self-attestation).",
		"Feedback to /board:",
		...boardFeedbackLines(focusedTask),
	);
	return lines.join("\n");
}

function detectedCommandsForLevel(levelId: QaLevel["id"], detected: readonly DetectedVerifyCommand[]): string[] {
	switch (levelId) {
		case "lint":
			return detected.filter((c) => c.kind === "lint" || c.kind === "check").map((c) => c.command);
		case "types":
			return detected.filter((c) => c.kind === "typecheck" || c.kind === "check").map((c) => c.command);
		case "tests":
			return detected.filter((c) => c.kind === "test").map((c) => c.command);
		case "integration":
			return detected.filter((c) => c.kind === "build" || c.kind === "check").map((c) => c.command);
		case "runtime":
		case "human acceptance":
			return [];
	}
}

function boardFeedbackLines(task: Task | undefined): string[] {
	if (task) {
		return [
			`- Record observed QA evidence: \`/board evidence ${task.id} <summary with command/exit proof>\``,
			`- File QA follow-up task for failures/gaps: \`/board qa ${task.id} <title>\` (or \`/board qa <JSON array>\`)`,
			`- Block on critical failure: \`/board block ${task.id} <reason>\``,
			`- Accept after human acceptance sign-off: \`/board accept ${task.id} <evidence>\``,
		];
	}
	return [
		"- Inspect board tasks: `/board status`",
		"- Record observed QA evidence: `/board evidence <id> <summary with command/exit proof>`",
		"- File QA follow-up task: `/board qa <parentId> <title>` (or `/board qa <JSON array>`)",
		"- Block or accept after human sign-off: `/board block <id> <reason>` | `/board accept <id> [evidence]`",
	];
}

function appendContextLines(lines: string[], flow: Flow, resolution: TaskResolution): void {
	if (flow.brief) {
		lines.push(`Plan brief: ${flow.brief}`);
	}
	if (resolution.kind !== "none") {
		lines.push(formatTaskBlock(resolution.task));
		if (resolution.focus) {
			lines.push(`Additional focus: ${resolution.focus}`);
		}
		return;
	}
	if (resolution.focus) {
		lines.push(`Target: ${resolution.focus}`);
	}
	const activeTasks = flow.tasks.filter((task) => task.status !== "done");
	if (activeTasks.length > 0) {
		lines.push("Active board tasks (optional context):");
		for (const task of activeTasks) {
			lines.push(formatTaskSummary(task));
		}
	}
}

function formatTaskBlock(task: Task): string {
	const lines = [`Task context: ${task.id} [${task.status}] ${task.title}`];
	if (task.areas.length > 0) {
		lines.push(`Areas: ${task.areas.join(", ")}`);
	}
	lines.push(
		"Acceptance criteria:",
		...(task.criteria.length > 0 ? task.criteria.map((item) => `- ${item}`) : ["- (none)"]),
		"Recorded evidence:",
		...(task.evidence.length > 0 ? task.evidence.map((item) => `- ${item}`) : ["- (none)"]),
	);
	return lines.join("\n");
}

function formatTaskSummary(task: Task): string {
	const criteria = task.criteria.length > 0 ? ` | criteria: ${task.criteria.join("; ")}` : "";
	const evidence = task.evidence.length > 0 ? ` | evidence: ${task.evidence.join("; ")}` : "";
	return `- ${task.id} [${task.status}] ${task.title}${criteria}${evidence}`;
}

function splitFirstToken(input: string): [string, string] {
	const trimmed = input.trim();
	if (!trimmed) return ["", ""];
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return [trimmed, ""];
	return [match[1], (match[2] ?? "").trim()];
}
