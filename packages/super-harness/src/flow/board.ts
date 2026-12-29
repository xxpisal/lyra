// Deterministic task readiness and /board workflow inspection and transition commands for Lyra.
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	blockOrphanedBatch,
	captureBranch,
	type Flow,
	liveBatches,
	load,
	parseTasks,
	save,
	type Task,
} from "./state.ts";

const QA_SCHEMA = "id, title, criteria: string[], dependsOn: string[], areas: string[], mode: 'afk' | 'human'";
const QA_EXAMPLE =
	'[{"id":"qa-1","title":"Fix edge case","criteria":["Regression test passes"],"dependsOn":["slice-1"],"areas":["src/module.ts"],"mode":"afk"}]';

const BOARD_USAGE = [
	"/board [show|status|help] | /board show <id>",
	"/board approve | /board archive",
	"/board reconcile    Confirm stopped workers and block the entire orphaned batch without replay",
	"/board accept <id> [evidence] | /board done <id> [evidence] | /board review <id> [evidence]",
	"/board block <id> [reason] | /board reopen <id> [reason] | /board evidence <id> <text>",
	"/board qa <parentId> <title> | /board qa <JSON array>",
].join("\n");

/**
 * Return up to `limit` independent AFK `todo` tasks in stable declaration order.
 * Requires an approved, non-archived plan, `done` dependencies, and no overlapping area paths
 * with running tasks or earlier selected tasks.
 */
export function ready(flow: Flow, limit: number): Task[] {
	if (flow.archived || !flow.approved) return [];
	if (Number.isNaN(limit) || limit <= 0) return [];
	const cap = Math.floor(limit);
	if (cap <= 0) return [];

	const taskById = new Map<string, Task>();
	const reservedAreas: string[] = [];
	for (const task of flow.tasks) {
		taskById.set(task.id, task);
		if (task.status === "running") {
			for (const area of task.areas) {
				reservedAreas.push(normalizeArea(area));
			}
		}
	}

	const selected: Task[] = [];
	for (const task of flow.tasks) {
		if (selected.length >= cap) break;
		if (task.mode !== "afk" || task.status !== "todo") continue;
		if (unmetDependencies(task, taskById).length > 0) continue;

		const candidateAreas = task.areas.map(normalizeArea);
		if (hasNormalizedAreaOverlap(candidateAreas, reservedAreas)) continue;

		selected.push(task);
		for (const area of candidateAreas) {
			reservedAreas.push(area);
		}
	}
	return selected;
}

/** Register the /board command on the Pi extension API without model calls or execution. */
export function registerBoard(pi: ExtensionAPI): void {
	pi.registerCommand("board", {
		description: "Inspect task readiness, dependencies, review/human acceptance, and manage board transitions",
		async handler(args, ctx) {
			await handleBoard(pi, args.trim(), ctx);
		},
	});
}

async function handleBoard(pi: ExtensionAPI, arg: string, ctx: ExtensionCommandContext): Promise<void> {
	const [rawAction, rest] = splitFirstToken(arg);
	const action = rawAction.toLowerCase();

	if (!action || action === "status") {
		ctx.ui.notify(formatBoard(load(ctx)), "info");
		return;
	}
	if (action === "help") {
		ctx.ui.notify(`Lyra /board commands:\n${BOARD_USAGE}`, "info");
		return;
	}
	if (action === "show") {
		const flow = load(ctx);
		if (!rest) {
			ctx.ui.notify(formatBoard(flow), "info");
			return;
		}
		const task = findTask(flow, rest);
		if (!task) {
			ctx.ui.notify(`Task "${rest}" not found.`, "warning");
			return;
		}
		ctx.ui.notify(formatTaskDetail(task, flow), "info");
		return;
	}

	const flow = load(ctx);
	const busy = runningWorkReason(pi, ctx, flow, action);
	if (busy) {
		ctx.ui.notify(busy, "warning");
		return;
	}

	switch (action) {
		case "reconcile":
			await reconcile(pi, flow, rest, ctx);
			return;
		case "approve":
			handleApprove(pi, flow, ctx);
			return;
		case "archive":
			handleArchive(pi, flow, ctx);
			return;
		case "accept":
		case "done":
			handleAccept(pi, flow, rest, ctx);
			return;
		case "review":
			handleHumanReview(pi, flow, rest, ctx);
			return;
		case "block":
			handleBlock(pi, flow, rest, ctx);
			return;
		case "reopen":
			handleReopen(pi, flow, rest, ctx);
			return;
		case "evidence":
			handleEvidence(pi, flow, rest, ctx);
			return;
		case "qa":
			handleQaFollowUp(pi, flow, rest, ctx);
			return;
		default:
			ctx.ui.notify(`Unknown /board action "${rawAction}".\n${BOARD_USAGE}`, "warning");
	}
}

async function reconcile(pi: ExtensionAPI, flow: Flow, rest: string, ctx: ExtensionCommandContext): Promise<void> {
	if (rest || !ctx.hasUI || ctx.signal?.aborted) {
		ctx.ui.notify("Use /board reconcile with no arguments in an interactive session.", "warning");
		return;
	}
	const running = flow.tasks.filter((task) => task.status === "running");
	if (flow.archived || running.length === 0) {
		ctx.ui.notify("No running batch on the active board to reconcile.", "warning");
		return;
	}
	const sameBranch = captureBranch(ctx);
	const confirmed = await ctx.ui.confirm(
		"Block the entire orphaned batch?",
		[
			"Confirm all workers have stopped. This does not stop workers, undo changes or replay tasks.",
			...running.map((task) => `- ${task.id}: ${task.title}`),
		].join("\n"),
		ctx.signal ? { signal: ctx.signal } : undefined,
	);
	if (!confirmed || ctx.signal?.aborted) {
		ctx.ui.notify("Cancelled reconciliation. No tasks changed.", "info");
		return;
	}
	if (!sameBranch() || runningWorkReason(pi, ctx, flow, "reconcile")) {
		ctx.ui.notify("Session or board changed during confirmation. Reconciliation cancelled.", "warning");
		return;
	}
	if (!trySave(pi, blockOrphanedBatch(flow), ctx)) return;
	ctx.ui.notify(
		`Blocked ${running.map((task) => task.id).join(", ")}. Inspect changes before /board reopen <id>.`,
		"info",
	);
}

function handleApprove(pi: ExtensionAPI, flow: Flow, ctx: ExtensionCommandContext): void {
	if (flow.archived) {
		ctx.ui.notify("Cannot approve an archived plan.", "warning");
		return;
	}
	if (flow.tasks.length === 0) {
		ctx.ui.notify("Cannot approve a plan with no tasks. Define slices with /slice set first.", "warning");
		return;
	}
	if (flow.approved) {
		ctx.ui.notify("Plan is already approved (plan approval only; no tasks executed).", "info");
		return;
	}
	const next: Flow = { ...flow, approved: true };
	if (!trySave(pi, next, ctx)) return;
	const readyTasks = ready(next, next.tasks.length);
	const readySummary = readyTasks.length > 0 ? readyTasks.map((t) => t.id).join(", ") : "none";
	ctx.ui.notify(
		`Plan approved (plan approval only; does not execute tasks). Ready AFK tasks: ${readySummary}.`,
		"info",
	);
}

function handleArchive(pi: ExtensionAPI, flow: Flow, ctx: ExtensionCommandContext): void {
	if (flow.archived) {
		ctx.ui.notify("Plan is already archived.", "info");
		return;
	}
	if (!flow.brief && !flow.prd && flow.tasks.length === 0) {
		ctx.ui.notify("No active plan to archive.", "warning");
		return;
	}
	const next: Flow = { ...flow, approved: false, archived: true };
	if (!trySave(pi, next, ctx)) return;
	ctx.ui.notify("Plan archived and approval cleared. No tasks are ready for execution.", "info");
}

function handleAccept(pi: ExtensionAPI, flow: Flow, rest: string, ctx: ExtensionCommandContext): void {
	if (flow.archived) {
		ctx.ui.notify("Cannot accept tasks in an archived plan.", "warning");
		return;
	}
	const [id, note] = splitFirstToken(rest);
	if (!id) {
		ctx.ui.notify("Usage: /board accept <id> [evidence]", "warning");
		return;
	}
	const task = findTask(flow, id);
	if (!task) {
		ctx.ui.notify(`Task "${id}" not found.`, "warning");
		return;
	}
	if (task.status === "done") {
		ctx.ui.notify(`Task "${id}" is already done.`, "info");
		return;
	}
	if (task.status === "blocked") {
		ctx.ui.notify(`Task "${id}" is blocked. Reopen it with /board reopen ${id} first.`, "warning");
		return;
	}
	if (task.mode === "afk" && task.status !== "review") {
		ctx.ui.notify(`AFK task "${id}" is "${task.status}"; only tasks in "review" can be accepted.`, "warning");
		return;
	}
	const unmet = unmetDependencies(task, taskMap(flow));
	if (unmet.length > 0) {
		ctx.ui.notify(`Cannot accept "${id}": dependencies not done (${unmet.join(", ")}).`, "warning");
		return;
	}

	const nextEvidence = note ? [...task.evidence, note] : task.evidence;
	const next = updateTask(flow, id, { status: "done", evidence: nextEvidence });
	if (!trySave(pi, next, ctx)) return;
	ctx.ui.notify(`Accepted task "${id}" -> done.`, "info");
}

function handleHumanReview(pi: ExtensionAPI, flow: Flow, rest: string, ctx: ExtensionCommandContext): void {
	if (flow.archived) {
		ctx.ui.notify("Cannot update tasks in an archived plan.", "warning");
		return;
	}
	const [id, note] = splitFirstToken(rest);
	if (!id) {
		ctx.ui.notify("Usage: /board review <id> [evidence]", "warning");
		return;
	}
	const task = findTask(flow, id);
	if (!task) {
		ctx.ui.notify(`Task "${id}" not found.`, "warning");
		return;
	}
	if (task.mode !== "human") {
		ctx.ui.notify(`Only human tasks can transition to review via /board review; "${id}" is an AFK task.`, "warning");
		return;
	}
	if (task.status === "review") {
		ctx.ui.notify(`Task "${id}" is already in review.`, "info");
		return;
	}
	if (task.status !== "todo") {
		ctx.ui.notify(`Cannot move human task "${id}" from "${task.status}" to review.`, "warning");
		return;
	}
	const unmet = unmetDependencies(task, taskMap(flow));
	if (unmet.length > 0) {
		ctx.ui.notify(`Cannot move "${id}" to review: dependencies not done (${unmet.join(", ")}).`, "warning");
		return;
	}

	const nextEvidence = note ? [...task.evidence, note] : task.evidence;
	const next = updateTask(flow, id, { status: "review", evidence: nextEvidence });
	if (!trySave(pi, next, ctx)) return;
	ctx.ui.notify(`Moved human task "${id}" -> review. Run /board accept ${id} when ready.`, "info");
}

function handleBlock(pi: ExtensionAPI, flow: Flow, rest: string, ctx: ExtensionCommandContext): void {
	if (flow.archived) {
		ctx.ui.notify("Cannot block tasks in an archived plan.", "warning");
		return;
	}
	const [id, reason] = splitFirstToken(rest);
	if (!id) {
		ctx.ui.notify("Usage: /board block <id> [reason]", "warning");
		return;
	}
	const task = findTask(flow, id);
	if (!task) {
		ctx.ui.notify(`Task "${id}" not found.`, "warning");
		return;
	}
	if (task.status === "blocked") {
		ctx.ui.notify(`Task "${id}" is already blocked.`, "info");
		return;
	}
	if (task.status === "done") {
		ctx.ui.notify(`Cannot block completed task "${id}". Reopen it first if needed.`, "warning");
		return;
	}

	const nextEvidence = reason ? [...task.evidence, `blocked: ${reason}`] : task.evidence;
	const next = updateTask(flow, id, { status: "blocked", evidence: nextEvidence });
	if (!trySave(pi, next, ctx)) return;
	ctx.ui.notify(`Blocked task "${id}".`, "info");
}

function handleReopen(pi: ExtensionAPI, flow: Flow, rest: string, ctx: ExtensionCommandContext): void {
	if (flow.archived) {
		ctx.ui.notify("Cannot reopen tasks in an archived plan.", "warning");
		return;
	}
	const [id, reason] = splitFirstToken(rest);
	if (!id) {
		ctx.ui.notify("Usage: /board reopen <id> [reason]", "warning");
		return;
	}
	const task = findTask(flow, id);
	if (!task) {
		ctx.ui.notify(`Task "${id}" not found.`, "warning");
		return;
	}
	if (task.status === "todo") {
		ctx.ui.notify(`Task "${id}" is already todo.`, "info");
		return;
	}

	if (task.status === "done") {
		const byId = taskMap(flow);
		const dependents = flow.tasks.filter(
			(other) => (other.status === "done" || other.status === "review") && dependencyIds(other, byId).has(id),
		);
		if (dependents.length > 0) {
			ctx.ui.notify(
				`Cannot reopen "${id}". Reopen dependent tasks first: ${dependents.map((t) => t.id).join(", ")}.`,
				"warning",
			);
			return;
		}
	}

	const nextEvidence = reason ? [...task.evidence, `reopened: ${reason}`] : task.evidence;
	const next = updateTask(flow, id, { status: "todo", evidence: nextEvidence });
	if (!trySave(pi, next, ctx)) return;
	ctx.ui.notify(`Reopened task "${id}" -> todo.`, "info");
}

function handleEvidence(pi: ExtensionAPI, flow: Flow, rest: string, ctx: ExtensionCommandContext): void {
	if (flow.archived) {
		ctx.ui.notify("Cannot record evidence in an archived plan.", "warning");
		return;
	}
	const [id, text] = splitFirstToken(rest);
	if (!id || !text) {
		ctx.ui.notify("Usage: /board evidence <id> <text>", "warning");
		return;
	}
	const task = findTask(flow, id);
	if (!task) {
		ctx.ui.notify(`Task "${id}" not found.`, "warning");
		return;
	}

	const next = updateTask(flow, id, { evidence: [...task.evidence, text] });
	if (!trySave(pi, next, ctx)) return;
	ctx.ui.notify(`Recorded evidence on task "${id}".`, "info");
}

function handleQaFollowUp(pi: ExtensionAPI, flow: Flow, rest: string, ctx: ExtensionCommandContext): void {
	if (flow.archived) {
		ctx.ui.notify("Cannot add QA follow-up to an archived plan.", "warning");
		return;
	}
	if (!rest) {
		ctx.ui.notify(
			`Provide a parent task and title, or a JSON array of tasks.\nUsage: /board qa <parentId> <title> | /board qa <JSON array>\nFormat: ${QA_SCHEMA}\nExample: ${QA_EXAMPLE}`,
			"warning",
		);
		return;
	}

	const parsed = parseQaDrafts(flow, rest);
	if (!parsed.ok) {
		ctx.ui.notify(parsed.error, "warning");
		return;
	}

	const next: Flow = {
		...flow,
		tasks: [...flow.tasks, ...parsed.added],
		approved: false,
	};
	if (!trySave(pi, next, ctx)) return;
	const ids = parsed.added.map((task) => task.id).join(", ");
	const approvalNote = flow.approved
		? " Plan approval invalidated; review and run /board approve."
		: " Plan remains unapproved.";
	ctx.ui.notify(`Added ${parsed.added.length} QA follow-up task(s): ${ids}.${approvalNote}`, "info");
}

function parseQaDrafts(flow: Flow, rest: string): { ok: true; added: Task[] } | { ok: false; error: string } {
	let draftItems: unknown[];
	if (rest.startsWith("[") || rest.startsWith("{")) {
		let rawParsed: unknown;
		try {
			rawParsed = JSON.parse(rest);
		} catch {
			return {
				ok: false,
				error: `Invalid QA JSON: Malformed task JSON\nExpected format: ${QA_SCHEMA}\nExample: ${QA_EXAMPLE}`,
			};
		}
		if (Array.isArray(rawParsed)) {
			if (rawParsed.length === 0) {
				return { ok: false, error: "Provide at least one QA follow-up task." };
			}
			draftItems = rawParsed;
		} else if (typeof rawParsed === "object" && rawParsed !== null) {
			draftItems = [rawParsed];
		} else {
			return {
				ok: false,
				error: `Invalid QA JSON: Expected an object or array\nExpected format: ${QA_SCHEMA}\nExample: ${QA_EXAMPLE}`,
			};
		}
	} else {
		const [parentId, title] = splitFirstToken(rest);
		if (!parentId || !title) {
			return {
				ok: false,
				error: `Usage: /board qa <parentId> <title> | /board qa <JSON array>\nFormat: ${QA_SCHEMA}`,
			};
		}
		const parent = findTask(flow, parentId);
		if (!parent) {
			return { ok: false, error: `Parent task "${parentId}" not found.` };
		}
		const existingIds = new Set(flow.tasks.map((task) => task.id));
		const qaId = nextQaTaskId(parent.id, existingIds);
		draftItems = [
			{
				id: qaId,
				title,
				criteria: [`QA follow-up for ${parent.id}: ${title}`],
				dependsOn: [parent.id],
				areas: [...parent.areas],
				mode: "afk",
			},
		];
	}

	// Validate combined DAG through state.parseTasks to enforce unique IDs, bounds, deps, and acyclicity.
	try {
		const combined = parseTasks(JSON.stringify([...flow.tasks, ...draftItems]));
		return { ok: true, added: combined.slice(flow.tasks.length) };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			error: `Invalid QA follow-up: ${message}\nExpected format: ${QA_SCHEMA}\nExample: ${QA_EXAMPLE}`,
		};
	}
}

function nextQaTaskId(parentId: string, existingIds: Set<string>): string {
	const prefix = parentId.slice(0, 56);
	for (let n = 1; ; n++) {
		const candidate = `${prefix}-qa-${n}`;
		if (!existingIds.has(candidate)) return candidate;
	}
}

function formatBoard(flow: Flow): string {
	const lines: string[] = [];
	const approvalLabel = flow.archived
		? "archived (excluded)"
		: flow.approved
			? "approved (plan only, no execution authority)"
			: "unapproved";
	lines.push(`Lyra Board | mode: ${flow.mode} | approval: ${approvalLabel} | tasks: ${flow.tasks.length}`);
	if (flow.brief) {
		const brief = flow.brief.length <= 120 ? flow.brief : `${flow.brief.slice(0, 117)}...`;
		lines.push(`Brief: ${brief}`);
	}
	if (flow.tasks.length === 0) {
		lines.push("No tasks on board. Use /slice set <JSON array> to add tasks.");
		return lines.join("\n");
	}

	const taskById = new Map<string, Task>(flow.tasks.map((task) => [task.id, task]));
	const readyTasks = ready(flow, flow.tasks.length);
	const readyIds = new Set(readyTasks.map((task) => task.id));

	const running = flow.tasks.filter((task) => task.status === "running");
	const review = flow.tasks.filter((task) => task.status === "review");
	const humanTodo = flow.tasks.filter((task) => task.mode === "human" && task.status === "todo");
	const blocked = flow.tasks.filter((task) => task.status === "blocked");
	const waitingAfk = flow.tasks.filter(
		(task) => task.mode === "afk" && task.status === "todo" && !readyIds.has(task.id),
	);
	const done = flow.tasks.filter((task) => task.status === "done");

	lines.push(
		`Summary: ready=${readyTasks.length}, running=${running.length}, review=${review.length}, human=${humanTodo.length}, blocked=${blocked.length}, waiting=${waitingAfk.length}, done=${done.length}`,
	);

	lines.push("");
	if (flow.archived) {
		lines.push("Ready (AFK): none (plan is archived)");
	} else if (!flow.approved) {
		lines.push("Ready (AFK): none (plan is unapproved; run /board approve)");
	} else if (readyTasks.length === 0) {
		lines.push("Ready (AFK): none");
	} else {
		lines.push("Ready (AFK):");
		for (const task of readyTasks) {
			lines.push(formatBoardTask(task, taskById));
		}
	}

	if (running.length > 0) {
		lines.push("", "Running:", "Only if all workers have stopped: /board reconcile");
		for (const task of running) {
			lines.push(formatBoardTask(task, taskById));
		}
	}

	if (review.length > 0) {
		lines.push("", "Review (awaiting human acceptance):");
		for (const task of review) {
			lines.push(formatBoardTask(task, taskById, { showCriteria: true }));
		}
	}

	if (humanTodo.length > 0) {
		lines.push("", "Human Tasks:");
		for (const task of humanTodo) {
			const unmet = unmetDependencies(task, taskById);
			const note = unmet.length > 0 ? `waiting on: ${unmet.join(", ")}` : "deps ready";
			lines.push(formatBoardTask(task, taskById, { note, showCriteria: true }));
		}
	}

	if (blocked.length > 0) {
		lines.push("", "Blocked:");
		for (const task of blocked) {
			lines.push(formatBoardTask(task, taskById));
		}
	}

	if (waitingAfk.length > 0) {
		lines.push("", "Waiting (AFK):");
		for (const task of waitingAfk) {
			const note = waitingReason(task, flow, taskById, readyIds);
			lines.push(formatBoardTask(task, taskById, { note }));
		}
	}

	if (done.length > 0) {
		lines.push("", "Done:");
		for (const task of done) {
			lines.push(formatBoardTask(task, taskById));
		}
	}

	return lines.join("\n");
}

function formatBoardTask(
	task: Task,
	taskById: Map<string, Task>,
	options: { note?: string; showCriteria?: boolean } = {},
): string {
	const suffix = options.note ? ` (${options.note})` : "";
	const lines = [`- ${task.id} [${task.mode}/${task.status}] ${task.title}${suffix}`];
	if (task.dependsOn.length > 0) {
		const deps = task.dependsOn.map((depId) => {
			const dep = taskById.get(depId);
			return dep ? `${depId}:${dep.status}` : `${depId}:missing`;
		});
		lines.push(`  deps: ${deps.join(", ")}`);
	}
	lines.push(`  areas: ${task.areas.join(", ")}`);
	if (options.showCriteria) {
		lines.push(`  criteria: ${task.criteria.join("; ")}`);
	}
	if (task.evidence.length > 0) {
		lines.push(`  evidence: ${task.evidence.join("; ")}`);
	}
	return lines.join("\n");
}

function formatTaskDetail(task: Task, flow: Flow): string {
	const taskById = new Map<string, Task>(flow.tasks.map((item) => [item.id, item]));
	const deps =
		task.dependsOn.length > 0
			? task.dependsOn
					.map((depId) => {
						const dep = taskById.get(depId);
						return dep ? `${depId} (${dep.status})` : `${depId} (missing)`;
					})
					.join(", ")
			: "none";
	const evidence = task.evidence.length > 0 ? task.evidence.map((item) => `  - ${item}`).join("\n") : "  (none)";
	const criteria = task.criteria.map((item) => `  - ${item}`).join("\n");
	return [
		`Task ${task.id} [${task.mode}/${task.status}]: ${task.title}`,
		`Dependencies: ${deps}`,
		`Areas: ${task.areas.join(", ")}`,
		`Criteria:\n${criteria}`,
		`Evidence:\n${evidence}`,
	].join("\n");
}

function waitingReason(task: Task, flow: Flow, taskById: Map<string, Task>, readyIds: Set<string>): string {
	if (flow.archived) return "plan archived";
	const unmet = unmetDependencies(task, taskById);
	if (unmet.length > 0) return `waiting on deps: ${unmet.join(", ")}`;
	if (!flow.approved) return "plan unapproved";

	const candidateAreas = task.areas.map(normalizeArea);
	const conflictIds: string[] = [];
	for (const other of flow.tasks) {
		if (other.id === task.id) continue;
		if (other.status !== "running" && !readyIds.has(other.id)) continue;
		if (hasNormalizedAreaOverlap(candidateAreas, other.areas.map(normalizeArea))) {
			conflictIds.push(other.id);
		}
	}
	if (conflictIds.length > 0) {
		return `area overlap with: ${conflictIds.join(", ")}`;
	}
	return "pending";
}

function runningWorkReason(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	flow: Flow,
	action: string,
): string | undefined {
	if (!ctx.isIdle() || ctx.hasPendingMessages()) {
		return `Wait for the active turn and pending messages to finish before running /board ${action}.`;
	}
	if (liveBatches.has(pi)) return "Wait for the live /nightshift batch to finish.";
	if (action !== "reconcile" && !flow.archived) {
		const running = flow.tasks.filter((task) => task.status === "running");
		if (running.length > 0) {
			const ids = running.map((task) => task.id).join(", ");
			return `Cannot run /board ${action} while task(s) are running: ${ids}.`;
		}
	}
	return undefined;
}

function dependencyIds(task: Task, taskById: Map<string, Task>): Set<string> {
	// Older boards may contain accepted tasks whose own prerequisites were reopened.
	const ids = new Set(task.dependsOn);
	for (const id of ids) {
		const dependency = taskById.get(id);
		if (!dependency) continue;
		for (const parent of dependency.dependsOn) ids.add(parent);
	}
	return ids;
}

function taskMap(flow: Flow): Map<string, Task> {
	return new Map(flow.tasks.map((item) => [item.id, item]));
}

function unmetDependencies(task: Task, taskById: Map<string, Task>): string[] {
	const unmet: string[] = [];
	for (const depId of dependencyIds(task, taskById)) {
		const dep = taskById.get(depId);
		if (!dep || dep.status !== "done") {
			unmet.push(depId);
		}
	}
	return unmet;
}

function normalizeArea(area: string): string {
	const cleaned = area.trim().replaceAll("\\", "/");
	if (!cleaned) return "";
	const wildcardIndex = cleaned.search(/[*?[]/);
	let base = cleaned;
	if (wildcardIndex !== -1) {
		const slashBeforeWildcard = cleaned.lastIndexOf("/", wildcardIndex);
		base = slashBeforeWildcard === -1 ? "" : cleaned.slice(0, slashBeforeWildcard);
	}
	const trimmed = base.replace(/\/+$/, "");
	if (!trimmed) return "";
	const normalized = path.posix.normalize(trimmed).replace(/^\/+/, "").replace(/\/+$/, "");
	if (normalized === "." || normalized === "") return "";
	return normalized;
}

function hasNormalizedAreaOverlap(areasA: string[], areasB: string[]): boolean {
	for (const a of areasA) {
		for (const b of areasB) {
			if (a === "" || b === "" || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
				return true;
			}
		}
	}
	return false;
}

function findTask(flow: Flow, id: string): Task | undefined {
	return flow.tasks.find((task) => task.id === id);
}

function updateTask(flow: Flow, id: string, patch: Partial<Pick<Task, "status" | "evidence">>): Flow {
	return {
		...flow,
		tasks: flow.tasks.map((task) => (task.id === id ? { ...task, ...patch } : task)),
	};
}

function splitFirstToken(input: string): [string, string] {
	const trimmed = input.trim();
	if (!trimmed) return ["", ""];
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return [trimmed, ""];
	return [match[1], (match[2] ?? "").trim()];
}

function trySave(pi: ExtensionAPI, flow: Flow, ctx: ExtensionCommandContext): boolean {
	try {
		save(pi, flow);
		return true;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`Failed to save workflow state: ${message}`, "warning");
		return false;
	}
}
