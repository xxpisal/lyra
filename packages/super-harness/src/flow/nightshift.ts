// Bounded opt-in /nightshift execution command for Lyra autonomous workflow batches.
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { redactSecrets } from "../secrets.ts";
import { ready } from "./board.ts";
import { captureBranch, type Flow, liveBatches, load, MAX_EVIDENCE, save, type Task } from "./state.ts";

export type RunTask = {
	(task: Task, ctx: ExtensionContext): Promise<{ ok: boolean; evidence: string[] }>;
	prepare?(ctx: ExtensionContext): { description: string; unchanged(): boolean; run: RunTask } | undefined;
};

export type NightshiftOptions = {
	/** Optional session concurrency policy cap (e.g. `() => specialistSession.limit`). Clamped to 1..8. */
	maxConcurrency?: number | (() => number);
};

type ParsedArgs =
	| { kind: "help" }
	| { kind: "preview"; concurrency: number }
	| { kind: "run"; concurrency: number }
	| { kind: "error"; message: string };

type TaskOutcome =
	| { kind: "review"; taskId: string; evidence: string[] }
	| { kind: "blocked"; taskId: string; evidence: string[] }
	| { kind: "error"; taskId: string; error: unknown }
	| { kind: "interrupted"; taskId: string; evidence?: string[]; error?: unknown };

const DEFAULT_CONCURRENCY = 1;
const MAX_CONCURRENCY = 8;
const MAX_EVIDENCE_CHARS = 2_000;

const NIGHTSHIFT_USAGE = [
	"/nightshift [preview] [1-8]    Dry preview of the next eligible conflict-free AFK batch (default)",
	"/nightshift run [1-8]          Confirm and execute one bounded batch (default concurrency: 1, max: 8)",
	"/nightshift help               Show /nightshift usage",
].join("\n");

/** Register the bounded, opt-in /nightshift command on the Pi extension API. */
export function registerNightshift(pi: ExtensionAPI, run: RunTask, options?: NightshiftOptions): void {
	pi.registerCommand("nightshift", {
		description: "Preview or run one bounded, explicitly confirmed batch of ready AFK tasks",
		async handler(args, ctx) {
			const parsed = parseArgs(args);
			switch (parsed.kind) {
				case "help":
					ctx.ui.notify(`Lyra /nightshift usage:\n${NIGHTSHIFT_USAGE}`, "info");
					return;
				case "error":
					ctx.ui.notify(`${parsed.message}\n${NIGHTSHIFT_USAGE}`, "warning");
					return;
				case "preview":
					handlePreview(run, ctx, parsed.concurrency, liveBatches.has(pi), options);
					return;
				case "run":
					await handleRun(pi, run, ctx, parsed.concurrency, options);
					return;
			}
		},
	});
}

function handlePreview(
	run: RunTask,
	ctx: ExtensionCommandContext,
	requestedConcurrency: number,
	activeBatch: boolean,
	options?: NightshiftOptions,
): void {
	const policyLimit = resolvePolicyLimit(options);
	if (policyLimit === 0) {
		ctx.ui.notify("Session concurrency policy disables /nightshift execution (limit 0).", "warning");
		return;
	}
	if (requestedConcurrency > policyLimit) {
		ctx.ui.notify(
			`Requested concurrency ${requestedConcurrency} exceeds session policy limit of ${policyLimit}.`,
			"warning",
		);
		return;
	}

	const flow = load(ctx);
	const blockers = collectPreconditionBlockers(flow, ctx, activeBatch);
	const batch = ready(flow, requestedConcurrency);

	const lines = [
		`Nightshift preview (dry run; no tasks dispatched) | mode: ${flow.mode} | approved: ${flow.approved ? "yes" : "no"} | archived: ${flow.archived ? "yes" : "no"} | concurrency: ${requestedConcurrency}/${policyLimit}`,
	];
	const plan = run.prepare?.(ctx);
	if (plan) lines.push(plan.description);
	else if (run.prepare) blockers.push("worker destinations unavailable");
	if (blockers.length > 0) {
		lines.push(`Not runnable: ${blockers.join("; ")}.`);
	}
	if (batch.length === 0) {
		lines.push("Eligible conflict-free AFK batch: none.");
	} else {
		lines.push(`Eligible conflict-free AFK batch (${batch.length} task${batch.length === 1 ? "" : "s"}):`);
		for (const task of batch) {
			lines.push(formatBatchTask(task));
		}
		if (blockers.length === 0) {
			const suffix = requestedConcurrency > 1 ? ` ${requestedConcurrency}` : "";
			lines.push(
				`Run /nightshift run${suffix} to confirm and execute this single batch (no auto-continuation or auto-merge).`,
			);
		}
	}

	ctx.ui.notify(lines.join("\n"), "info");
}

async function handleRun(
	pi: ExtensionAPI,
	run: RunTask,
	ctx: ExtensionCommandContext,
	requestedConcurrency: number,
	options?: NightshiftOptions,
): Promise<void> {
	const policyLimit = resolvePolicyLimit(options);
	if (policyLimit === 0) {
		ctx.ui.notify("Session concurrency policy disables /nightshift execution (limit 0).", "warning");
		return;
	}
	if (requestedConcurrency > policyLimit) {
		ctx.ui.notify(
			`Requested concurrency ${requestedConcurrency} exceeds session policy limit of ${policyLimit}.`,
			"warning",
		);
		return;
	}
	if (ctx.signal?.aborted) {
		ctx.ui.notify("Cancelled /nightshift; operation was aborted.", "info");
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify("Cannot run /nightshift without an interactive UI for explicit per-run confirmation.", "warning");
		return;
	}

	const flow = load(ctx);
	const blockers = collectPreconditionBlockers(flow, ctx, liveBatches.has(pi));
	if (blockers.length > 0) {
		ctx.ui.notify(`Cannot run /nightshift: ${blockers.join("; ")}.`, "warning");
		return;
	}

	const batch = ready(flow, requestedConcurrency);
	if (batch.length === 0) {
		ctx.ui.notify("No ready conflict-free AFK tasks available for /nightshift.", "info");
		return;
	}

	const sameBranch = captureBranch(ctx);
	const plan = run.prepare?.(ctx);
	if (run.prepare && !plan) return ctx.ui.notify("Worker destinations unavailable. No dispatch.", "warning");
	const dispatch = plan?.run ?? run;
	const confirmed = await ctx.ui.confirm(
		`Run /nightshift batch (${batch.length} task${batch.length === 1 ? "" : "s"}, concurrency ${requestedConcurrency})?`,
		[plan?.description, formatConfirmBody(batch, requestedConcurrency, policyLimit)].filter(Boolean).join("\n"),
		ctx.signal ? { signal: ctx.signal } : undefined,
	);
	if (!confirmed || ctx.signal?.aborted) {
		ctx.ui.notify("Cancelled /nightshift; no tasks dispatched.", "info");
		return;
	}

	// Re-validate preconditions and exact eligible batch after awaiting user confirmation.
	const currentPolicyLimit = resolvePolicyLimit(options);
	if (currentPolicyLimit === 0 || requestedConcurrency > currentPolicyLimit) {
		ctx.ui.notify(
			`Session concurrency policy changed during confirmation (limit ${currentPolicyLimit}); cancelled /nightshift without dispatching.`,
			"warning",
		);
		return;
	}

	const freshFlow = load(ctx);
	const postBlockers = collectPreconditionBlockers(freshFlow, ctx, liveBatches.has(pi));
	if (postBlockers.length > 0) {
		ctx.ui.notify(`Cancelled /nightshift after confirmation: ${postBlockers.join("; ")}.`, "warning");
		return;
	}

	const freshBatch = ready(freshFlow, requestedConcurrency);
	if ((plan && !plan.unchanged()) || !sameBranch() || !sameBatch(batch, freshBatch)) {
		ctx.ui.notify(
			"Session, branch or eligible tasks changed, or worker destinations changed during confirmation; cancelled /nightshift without dispatching. Re-run /nightshift run to review the updated batch.",
			"warning",
		);
		return;
	}

	liveBatches.add(pi);
	// Abort can finish the command before a worker stops touching its workspace.
	let pending = 1;
	function release() {
		if (--pending === 0) liveBatches.delete(pi);
	}
	const trackedRun: RunTask = async (task, context) => {
		pending++;
		try {
			return await dispatch(task, context);
		} finally {
			release();
		}
	};
	try {
		await dispatchWave(pi, ctx, freshFlow, freshBatch, trackedRun);
	} finally {
		release();
	}
}

/** Dispatch an already confirmed wave under the caller's live batch lock. */
export async function dispatchWave(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	freshFlow: Flow,
	freshBatch: Task[],
	run: RunTask,
	owner: "nightshift" | "autopilot" = "nightshift",
): Promise<boolean> {
	const batchIds = new Set(freshBatch.map((task) => task.id));
	const dispatchedById = new Map(freshBatch.map((task) => [task.id, cloneTask(task, "running")]));

	const dispatchedFlow: Flow = {
		...freshFlow,
		tasks: freshFlow.tasks.map((task) => (batchIds.has(task.id) ? { ...task, status: "running" } : task)),
	};
	if (!trySave(pi, dispatchedFlow, ctx)) return false;

	const dispatchSessionId = ctx.sessionManager.getSessionId();
	const dispatchLeafId = ctx.sessionManager.getLeafId();

	const outcomes = await Promise.all(
		freshBatch.map((task) => runSingleTask(cloneTask(task, "running"), ctx, run, owner)),
	);

	if (owner === "autopilot" && ctx.sessionManager.getLeafId() !== dispatchLeafId) {
		ctx.ui.notify("Branch changed; discarded stale results. Inspect /board before reconciling.", "warning");
		return false;
	}
	return persistOutcomes(pi, ctx, outcomes, dispatchedById, dispatchSessionId, dispatchLeafId, owner);
}

async function runSingleTask(
	task: Task,
	ctx: ExtensionContext,
	run: RunTask,
	owner: "nightshift" | "autopilot",
): Promise<TaskOutcome> {
	const signal = ctx.signal;
	if (signal?.aborted) {
		return { kind: "interrupted", taskId: task.id };
	}

	let runPromise: Promise<{ ok: boolean; evidence: string[] }>;
	try {
		runPromise = run(task, ctx);
	} catch (error) {
		return signal?.aborted
			? { kind: "interrupted", taskId: task.id, error }
			: { kind: "error", taskId: task.id, error };
	}

	// Background commands can wait for actual shutdown before releasing the shared lock.
	if (!signal || owner === "autopilot") {
		return settleRunPromise(task.id, runPromise, signal);
	}

	let onAbort: (() => void) | undefined;
	const abortPromise = new Promise<TaskOutcome>((resolve) => {
		onAbort = () => resolve({ kind: "interrupted", taskId: task.id });
		signal.addEventListener("abort", onAbort, { once: true });
	});

	// Attach a no-op rejection handler in case abort wins and the underlying promise rejects later.
	const settledPromise = settleRunPromise(task.id, runPromise, signal);
	try {
		return await Promise.race([settledPromise, abortPromise]);
	} finally {
		if (onAbort) {
			signal.removeEventListener("abort", onAbort);
		}
	}
}

async function settleRunPromise(
	taskId: string,
	runPromise: Promise<{ ok: boolean; evidence: string[] }>,
	signal?: AbortSignal,
): Promise<TaskOutcome> {
	try {
		const result = await runPromise;
		if (signal?.aborted) {
			return { kind: "interrupted", taskId, evidence: result.evidence };
		}
		return result.ok
			? { kind: "review", taskId, evidence: result.evidence }
			: { kind: "blocked", taskId, evidence: result.evidence };
	} catch (error) {
		if (signal?.aborted) {
			return { kind: "interrupted", taskId, error };
		}
		return { kind: "error", taskId, error };
	}
}

function persistOutcomes(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	outcomes: TaskOutcome[],
	dispatchedById: Map<string, Task>,
	dispatchSessionId: string,
	dispatchLeafId: string | null,
	owner: "nightshift" | "autopilot",
): boolean {
	if (ctx.sessionManager.getSessionId() !== dispatchSessionId || !branchHasEntry(ctx, dispatchLeafId)) {
		ctx.ui.notify(
			"Discarded stale /nightshift results because the session or branch changed while tasks were running.",
			"warning",
		);
		return false;
	}

	const latestFlow = load(ctx);
	if (latestFlow.archived) {
		ctx.ui.notify(
			"Discarded stale /nightshift results because the plan was archived while tasks were running.",
			"warning",
		);
		return false;
	}

	const outcomeById = new Map(outcomes.map((outcome) => [outcome.taskId, outcome]));
	const reviewIds: string[] = [];
	const blockedIds: string[] = [];
	const interruptedIds: string[] = [];
	const staleIds: string[] = [];

	const nextTasks = latestFlow.tasks.map((task) => {
		const outcome = outcomeById.get(task.id);
		if (!outcome) return task;

		const dispatched = dispatchedById.get(task.id);
		if (!dispatched || task.status !== "running" || !sameTaskDefinition(task, dispatched)) {
			staleIds.push(task.id);
			return task;
		}

		const { status, addedEvidence, interrupted } = resolveTaskTransition(outcome);
		if (status === "review") reviewIds.push(task.id);
		else blockedIds.push(task.id);
		if (interrupted) interruptedIds.push(task.id);

		return {
			...task,
			status,
			evidence: mergeEvidence(task.evidence, addedEvidence),
		};
	});

	for (const outcome of outcomes) {
		if (!latestFlow.tasks.some((task) => task.id === outcome.taskId)) {
			staleIds.push(outcome.taskId);
		}
	}

	if (reviewIds.length === 0 && blockedIds.length === 0) {
		ctx.ui.notify(`Discarded stale /nightshift results for task(s): ${staleIds.join(", ")}.`, "warning");
		return false;
	}

	const updatedFlow: Flow = { ...latestFlow, tasks: nextTasks };
	if (!trySave(pi, updatedFlow, ctx)) return false;

	const lines = [
		owner === "autopilot"
			? "Mission wave finished (no auto-merge)."
			: "Nightshift batch finished (single bounded batch; no automatic continuation or auto-merge).",
	];
	if (reviewIds.length > 0) {
		lines.push(`Review (awaiting human /board accept): ${reviewIds.join(", ")}`);
	}
	if (blockedIds.length > 0) {
		lines.push(`Blocked: ${blockedIds.join(", ")}`);
	}
	if (interruptedIds.length > 0) {
		lines.push(`Interrupted: ${interruptedIds.join(", ")}`);
	}
	if (staleIds.length > 0) {
		lines.push(`Discarded stale results: ${staleIds.join(", ")}`);
	}

	const level = blockedIds.length > 0 || staleIds.length > 0 || interruptedIds.length > 0 ? "warning" : "info";
	ctx.ui.notify(lines.join("\n"), level);
	return level === "info";
}

function resolveTaskTransition(outcome: TaskOutcome): {
	status: "review" | "blocked";
	addedEvidence: string[];
	interrupted: boolean;
} {
	switch (outcome.kind) {
		case "review":
			return {
				status: "review",
				addedEvidence: sanitizeEvidence(outcome.evidence),
				interrupted: false,
			};
		case "blocked": {
			const sanitized = sanitizeEvidence(outcome.evidence);
			return {
				status: "blocked",
				addedEvidence: sanitized.length > 0 ? sanitized : ["blocked: nightshift task failed"],
				interrupted: false,
			};
		}
		case "error": {
			const message = formatRedactedError(outcome.error);
			return {
				status: "blocked",
				addedEvidence: [truncateEvidence(`error: ${message}`)],
				interrupted: false,
			};
		}
		case "interrupted": {
			const sanitized = outcome.evidence ? sanitizeEvidence(outcome.evidence) : [];
			const reason = outcome.error
				? truncateEvidence(`interrupted: ${formatRedactedError(outcome.error)}`)
				: "interrupted: nightshift batch aborted before completion";
			return {
				status: "blocked",
				addedEvidence: [...sanitized, reason],
				interrupted: true,
			};
		}
	}
}

export function collectPreconditionBlockers(flow: Flow, ctx: ExtensionCommandContext, activeBatch: boolean): string[] {
	const blockers: string[] = [];
	if (flow.archived) blockers.push("plan is archived");
	if (flow.mode !== "autonomous") blockers.push(`mode is "${flow.mode}" (requires "autonomous")`);
	if (!flow.approved) blockers.push("plan is not approved (run /board approve)");
	if (!ctx.isIdle() || ctx.hasPendingMessages()) blockers.push("session is not idle");
	if (activeBatch) blockers.push("a /nightshift batch is already running");
	if (!flow.archived) {
		const running = flow.tasks.filter((task) => task.status === "running");
		if (running.length > 0) {
			blockers.push(`task(s) already running: ${running.map((task) => task.id).join(", ")}`);
		}
	}
	return blockers;
}

function parseArgs(raw: string): ParsedArgs {
	const trimmed = raw.trim();
	if (!trimmed) return { kind: "preview", concurrency: DEFAULT_CONCURRENCY };

	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return { kind: "preview", concurrency: DEFAULT_CONCURRENCY };

	const first = match[1].toLowerCase();
	const rest = (match[2] ?? "").trim();

	if (first === "help" || first === "-h" || first === "--help") {
		return rest
			? { kind: "error", message: `Unexpected argument "${rest}" for /nightshift help.` }
			: { kind: "help" };
	}
	if (first === "run") {
		const parsed = parseConcurrency(rest);
		return parsed.ok ? { kind: "run", concurrency: parsed.value } : { kind: "error", message: parsed.error };
	}
	if (first === "preview" || first === "dry" || first === "status") {
		const parsed = parseConcurrency(rest);
		return parsed.ok ? { kind: "preview", concurrency: parsed.value } : { kind: "error", message: parsed.error };
	}

	const direct = parseConcurrency(trimmed);
	if (direct.ok) {
		return { kind: "preview", concurrency: direct.value };
	}
	return { kind: "error", message: `Unknown /nightshift argument "${trimmed}".` };
}

function parseConcurrency(raw: string): { ok: true; value: number } | { ok: false; error: string } {
	if (!raw) return { ok: true, value: DEFAULT_CONCURRENCY };
	const match = /^(?:(?:--concurrency|-c)\s+|(?:--concurrency=|concurrency=))?(\S+)$/.exec(raw);
	if (!match) {
		return { ok: false, error: `Invalid concurrency "${raw}". Expected an integer from 1 to ${MAX_CONCURRENCY}.` };
	}
	const token = match[1];
	if (!/^[1-8]$/.test(token)) {
		return { ok: false, error: `Invalid concurrency "${token}". Expected an integer from 1 to ${MAX_CONCURRENCY}.` };
	}
	return { ok: true, value: Number(token) };
}

export function resolvePolicyLimit(options?: NightshiftOptions): number {
	const raw = typeof options?.maxConcurrency === "function" ? options.maxConcurrency() : options?.maxConcurrency;
	if (raw === undefined || raw === Number.POSITIVE_INFINITY) return MAX_CONCURRENCY;
	if (Number.isNaN(raw) || raw < 1) return 0;
	return Math.min(MAX_CONCURRENCY, Math.floor(raw));
}

function formatConfirmBody(batch: Task[], requestedConcurrency: number, policyLimit: number): string {
	return [
		`Dispatching ${batch.length} conflict-free AFK task${batch.length === 1 ? "" : "s"} (concurrency ${requestedConcurrency}/${policyLimit}):`,
		...batch.map(formatBatchTask),
		"",
		"Bounded execution: runs this single batch only, never auto-continues, and never auto-merges.",
		"Completed tasks move to review for human acceptance; failures move to blocked.",
	].join("\n");
}

export function formatBatchTask(task: Task): string {
	return `- ${task.id}: ${task.title} | areas: ${task.areas.join(", ")}`;
}

function sanitizeEvidence(items: string[]): string[] {
	const out: string[] = [];
	for (const item of items) {
		const trimmed = redactSecrets(item).text.trim();
		if (!trimmed) continue;
		out.push(truncateEvidence(trimmed));
	}
	return out;
}

function formatRedactedError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	return redactSecrets(raw).text.trim() || "unknown error";
}

function truncateEvidence(text: string): string {
	return text.length <= MAX_EVIDENCE_CHARS ? text : `${text.slice(0, MAX_EVIDENCE_CHARS - 3)}...`;
}

function mergeEvidence(existing: string[], added: string[]): string[] {
	if (added.length === 0) return existing;
	const combined = [...existing, ...added];
	return combined.length <= MAX_EVIDENCE ? combined : combined.slice(-MAX_EVIDENCE);
}

function cloneTask(task: Task, status: Task["status"]): Task {
	return {
		id: task.id,
		title: task.title,
		criteria: [...task.criteria],
		dependsOn: [...task.dependsOn],
		areas: [...task.areas],
		mode: task.mode,
		status,
		evidence: [...task.evidence],
	};
}

export function sameBatch(a: Task[], b: Task[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (!sameTaskDefinition(a[i], b[i])) return false;
	}
	return true;
}

function sameTaskDefinition(a: Task, b: Task): boolean {
	return (
		a.id === b.id &&
		a.title === b.title &&
		a.mode === b.mode &&
		sameStrings(a.criteria, b.criteria) &&
		sameStrings(a.dependsOn, b.dependsOn) &&
		sameStrings(a.areas, b.areas)
	);
}

function sameStrings(a: string[], b: string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function branchHasEntry(ctx: ExtensionContext, entryId: string | null): boolean {
	if (entryId === null) return true;
	return ctx.sessionManager.getBranch().some((entry) => entry.id === entryId);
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
