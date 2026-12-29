// Branch-local task progress and effect reconciliation. Never replay a call.
import { randomUUID } from "node:crypto";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	recoveryKey as callKey,
	describeProgress,
	followUp,
	readOnly,
	taskEntryType,
	taskProgress,
} from "./task-progress.ts";

const entryType = "super-harness:recovery:v1";
const limit = 128;
const knownTools = new Set([
	"edit",
	"write",
	"bash",
	"powershell",
	"invoke_harness",
	"agy",
	"proof_test",
	"run_swarm",
	"create_harness",
	"delete_harness",
	"promote_harness",
	"record_decision",
]);
const usage = "/recovery [inspect | resume | discard | status | review | ack <id> | continue]";
const damaged = "Incomplete recovery journal. Verify the transcript and external state before starting a new session.";
const warning = "Unresolved tool effects. Verify external state before continuing. Use /recovery review.";

type Outcome = "completed" | "failed" | "skipped" | "acknowledged";
type RecordEntry = { id: string; state: "started"; tool: string } | { id: string; state: Outcome };

/** Pi buffers custom entries until the first conversation message, even with a session path. */
export function hasDurableRecovery(ctx: ExtensionContext): boolean {
	return (
		!!ctx.sessionManager.getSessionFile() &&
		ctx.sessionManager
			.getEntries()
			.some(
				(entry) =>
					entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"),
			)
	);
}

/** Register after permission checks. Resuming requires a live session budget and exclusivity guard. */
export function registerRecovery(pi: ExtensionAPI, canContinue?: (ctx: ExtensionContext) => boolean) {
	const pending = new Map<string, { tool: string; started: number }>();
	const recent = new Map<string, { tool: string; state: Outcome }>();
	// Only calls admitted in this run can finish. A rejected duplicate also emits an execution end.
	const running = new Map<string, number>();
	const uncertain = new Set<string>();
	let directId: string | undefined;
	let queuedAt: number | undefined;
	let revision = 0;
	let confirming = false;
	let userRun = false;
	let incomplete = false;
	let journalLeaf: string | null | undefined;

	pi.on("agent_start", () => {
		queuedAt = undefined;
		revision++;
	});
	// Custom runs such as proof have their own scope and may pin the leaf at settlement.
	pi.on("message_end", ({ message }) => {
		if (message.role === "user") userRun = true;
	});
	pi.on("agent_settled", (event, ctx) => {
		if (!userRun) return;
		userRun = false;
		const progress = taskProgress(ctx.sessionManager.getBranch(), event);
		if (!progress || progress.discarded || progress.stale) return;
		try {
			pi.appendEntry(taskEntryType, progress.snapshot);
		} catch {
			ctx.ui.notify("Could not save task progress. Review the transcript and session storage.", "warning");
		}
	});
	pi.on("session_shutdown", () => {
		queuedAt = undefined;
		userRun = false;
		revision++;
	});

	function currentTask(action: "resume" | "discard", ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || !ctx.hasUI || !ctx.isProjectTrusted()) {
			ctx.ui.notify("Task recovery requires a trusted interactive TUI.", "warning");
			return;
		}
		// Pi reports asynchronous submission errors outside this handler. A later explicit,
		// confirmed retry is possible if no run started and no message is pending.
		if (
			(queuedAt !== undefined && Date.now() - queuedAt < 30_000) ||
			userRun ||
			!ctx.isIdle() ||
			ctx.hasPendingMessages() ||
			running.size ||
			(action === "resume" && !canContinue?.(ctx))
		) {
			ctx.ui.notify("Recovery unavailable. Finish pending work and check the live budget.", "warning");
			return;
		}
		const manager = ctx.sessionManager;
		const branch = manager.getBranch();
		if (action === "resume") {
			// Recheck saved effects as well as live ones on both sides of approval. Appending a
			// journal entry doesn't emit session_tree, and a failed write may exist only in memory.
			if (!incomplete && !pending.size && journalLeaf !== manager.getLeafId()) loadJournal(ctx, branch);
			if (incomplete || pending.size) {
				ctx.ui.notify(incomplete ? damaged : warning, "warning");
				return;
			}
		}
		const progress = taskProgress(branch);
		if (!progress || progress.discarded || progress.stale) {
			ctx.ui.notify(describeProgress(progress), "warning");
			return;
		}
		if (
			!manager.getSessionFile() ||
			manager.getHeader()?.cwd !== ctx.cwd ||
			!manager.buildContextEntries().some((entry) => entry.id === progress.id)
		) {
			ctx.ui.notify("Task is missing from the saved project context. Restate the request.", "warning");
			return;
		}
		return progress.snapshot;
	}

	async function confirmTask(action: "resume" | "discard", ctx: ExtensionContext) {
		if (confirming) return;
		const target = currentTask(action, ctx);
		if (!target) return;
		const { cwd, sessionManager } = ctx;
		const session = sessionManager.getSessionId();
		const leaf = sessionManager.getLeafId();
		const before = revision;
		const prompt =
			action === "resume"
				? followUp
				: "Hide this task on this branch? This does not erase history, undo actions or acknowledge effects.";
		confirming = true;
		try {
			const title = `${action === "resume" ? "Continue" : "Discard"} task ${target.task} (${target.result})?`;
			if (!(await ctx.ui.confirm(title, prompt))) return;
		} finally {
			confirming = false;
		}
		const current = currentTask(action, ctx);
		if (!current) return;
		if (
			before !== revision ||
			cwd !== ctx.cwd ||
			session !== ctx.sessionManager.getSessionId() ||
			leaf !== ctx.sessionManager.getLeafId() ||
			target.task !== current.task ||
			target.evidence !== current.evidence
		) {
			ctx.ui.notify("Branch or task changed. Review it before continuing.", "warning");
			return;
		}
		if (action === "discard") {
			try {
				pi.appendEntry(taskEntryType, { task: target.task, evidence: target.evidence, result: "discarded" });
			} catch {
				return ctx.ui.notify("Cannot save discard. Check session storage.", "warning");
			}
			ctx.ui.notify("Task discarded. Tool effects are unchanged.", "info");
			return;
		}
		// Pi dispatches asynchronously; idle alone cannot exclude a second submission.
		queuedAt = Date.now();
		try {
			pi.sendUserMessage(followUp);
		} catch {
			queuedAt = undefined;
			ctx.ui.notify("Could not send the recovery follow-up.", "error");
		}
	}

	function apply(record: RecordEntry, started: number): void {
		const { id, state } = record;
		if (state === "started") {
			if (pending.size < limit && !pending.has(id) && !recent.has(id)) {
				pending.set(id, { tool: record.tool, started });
			} else incomplete = true;
			return;
		}
		const call = pending.get(id);
		if (!call) {
			incomplete = true;
			return;
		}
		pending.delete(id);
		recent.set(id, { tool: call.tool, state });
		if (recent.size > limit) recent.delete(recent.keys().next().value!);
	}

	function record(entry: RecordEntry, ctx: ExtensionContext): boolean {
		try {
			pi.appendEntry(entryType, entry);
		} catch {
			if (journalLeaf !== ctx.sessionManager.getLeafId()) incomplete = true;
			return false;
		}
		journalLeaf = ctx.sessionManager.getLeafId();
		apply(entry, Date.now());
		return true;
	}

	function restore(ctx: ExtensionContext): void {
		revision++;
		userRun = false;
		uncertain.clear();
		directId = undefined;
		running.clear();
		loadJournal(ctx);
		if (incomplete || pending.size) ctx.ui.notify(incomplete ? damaged : warning, "warning");
	}

	function loadJournal(ctx: ExtensionContext, branch = ctx.sessionManager.getBranch()): void {
		incomplete = false;
		pending.clear();
		recent.clear();
		journalLeaf = ctx.sessionManager.getLeafId();
		for (const entry of branch) readEntry(entry);
	}

	// Appends do not emit session_tree. Walk only the suffix since the last observation.
	function refreshJournal(ctx: ExtensionContext): void {
		const manager = ctx.sessionManager;
		const leaf = manager.getLeafId();
		if (incomplete || leaf === journalLeaf) return;
		if (journalLeaf === undefined) {
			loadJournal(ctx);
			return;
		}
		const added: SessionEntry[] = [];
		let id = leaf;
		while (id !== journalLeaf) {
			const entry = id && manager.getEntry(id);
			if (!entry) {
				// Never replace live effects on a branch change without a restore.
				if (pending.size) incomplete = true;
				else loadJournal(ctx);
				return;
			}
			if (entry.type === "custom" && entry.customType === entryType) added.push(entry);
			id = entry.parentId;
		}
		for (const entry of added.reverse()) readEntry(entry);
		journalLeaf = leaf;
	}

	function readEntry(entry: SessionEntry): void {
		if (entry.type !== "custom" || entry.customType !== entryType) return;
		const parsed = parseEntry(entry.data);
		if (parsed && !running.has(parsed.id)) apply(parsed, Date.parse(entry.timestamp));
		else incomplete = true;
	}

	pi.on("session_start", (_, ctx) => restore(ctx));
	pi.on("session_tree", (_, ctx) => restore(ctx));

	// A parallel duplicate can fail validation before tool_call. Its skipped end must not close the original.
	pi.on("tool_execution_start", (event) => {
		if (!running.size || readOnly.has(event.toolName)) return;
		const id = callKey(event.toolCallId);
		const duplicates = running.get(id);
		if (duplicates !== undefined) running.set(id, duplicates + 1);
	});

	pi.on("tool_call", (event, ctx) => {
		if (readOnly.has(event.toolName)) return;
		refreshJournal(ctx);
		const id = callKey(event.toolCallId);
		if (incomplete || pending.size > running.size)
			return { block: true, terminate: true, reason: incomplete ? damaged : warning };
		if (pending.has(id) || recent.has(id)) {
			return {
				block: true,
				terminate: true,
				reason: "Duplicate tool call ID. Do not replay. See /recovery status.",
			};
		}
		if (pending.size >= limit) {
			return { block: true, terminate: true, reason: "Too many concurrent tool calls for recovery." };
		}
		const tool = knownTools.has(event.toolName) ? event.toolName : "other";
		if (!record({ id, tool, state: "started" }, ctx)) {
			return { block: true, terminate: true, reason: "Cannot journal tool execution. Check session storage." };
		}
		running.set(id, 0);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (readOnly.has(event.toolName)) return;
		const id = callKey(event.toolCallId);
		const duplicates = running.get(id);
		if (duplicates === undefined) return;
		// Pi omits durationMs for calls that never reached execute(), including later permission denials.
		const skipped = event.isError && event.durationMs === undefined;
		if (skipped && duplicates > 0) {
			running.set(id, duplicates - 1);
			return;
		}
		// Don't advance the journal past effects appended while this call ran.
		refreshJournal(ctx);
		running.delete(id);
		// An abort or failed journal write leaves the durable start unresolved. Warn once per batch.
		const state = skipped ? "skipped" : event.isError ? "failed" : "completed";
		const interrupted =
			!skipped &&
			event.isError &&
			(event.toolName === "bash" || event.toolName === "powershell") &&
			shellInterrupted(event.result);
		if (uncertain.delete(id) || ctx.signal?.aborted || interrupted || !record({ id, state }, ctx)) {
			if (pending.size === running.size + 1) ctx.ui.notify(warning, "warning");
		}
	});

	pi.on("agent_end", (_, ctx) => {
		// A background slash command outlives unrelated agent turns.
		if (running.size === (directId ? 1 : 0)) return;
		for (const id of running.keys()) if (id !== directId) running.delete(id);
		uncertain.clear();
		ctx.ui.notify(warning, "warning");
	});

	pi.registerCommand("recovery", {
		description: `Review task progress and tool effects without replay: ${usage}`,
		async handler(args, ctx) {
			const action = args.trim();
			if (action === "continue" || action === "resume") return confirmTask("resume", ctx);
			if (action === "discard") return confirmTask(action, ctx);
			refreshJournal(ctx);
			const ack = /^ack\s+([a-f0-9]{24})$/.exec(action);
			if (ack) {
				const id = ack[1];
				if (incomplete) {
					ctx.ui.notify(damaged, "warning");
				} else if (!ctx.isIdle() || running.size || userRun || ctx.hasPendingMessages()) {
					ctx.ui.notify("Wait for execution to finish before acknowledging effects.", "warning");
				} else if (!pending.has(id)) {
					ctx.ui.notify("No such unresolved call on this branch. Use /recovery review.", "warning");
				} else if (!record({ id, state: "acknowledged" }, ctx)) {
					ctx.ui.notify("Cannot save acknowledgement. Check session storage.", "warning");
				} else {
					ctx.ui.notify(`Acknowledged ${id}. Nothing replayed. ${pending.size} unresolved.`, "info");
				}
				return;
			}
			if (action && action !== "status" && action !== "review" && action !== "inspect") {
				ctx.ui.notify(`Usage: ${usage}`, "warning");
				return;
			}
			const unresolved = pending.size - running.size;
			const lines = [
				`Recovery on this branch: ${unresolved} unresolved, ${running.size} running. No automatic replay.`,
			];
			for (const [id, { tool, started }] of pending) {
				const time = Number.isFinite(started) ? new Date(started).toISOString() : "unknown time";
				lines.push(`${running.has(id) ? "running" : "unresolved"} ${tool} ${time} ${id}`);
			}
			if (unresolved)
				lines.push("Check the transcript and external state, then /recovery ack <id> for each verified call.");
			for (const [id, { tool, state }] of [...recent].slice(-5)) lines.push(`${state} ${tool} ${id}`);
			if (incomplete) lines.push(damaged);
			lines.push(describeProgress(taskProgress(ctx.sessionManager.getBranch()), userRun ? "active" : "idle"));
			ctx.ui.notify(lines.join("\n"), unresolved || incomplete ? "warning" : "info");
		},
	});

	// Slash commands do not emit tool_call or tool_execution_end.
	function beginDirect(tool: "agy" | "proof_test", ctx: ExtensionContext) {
		if (directId) throw new Error("Another direct command is running.");
		refreshJournal(ctx);
		if (incomplete || pending.size > running.size) throw new Error(incomplete ? damaged : warning);
		const id = callKey(randomUUID());
		if (pending.size >= limit || !record({ id, tool, state: "started" }, ctx)) {
			throw new Error(`Cannot journal ${tool}. Check /recovery and session storage.`);
		}
		running.set(id, 0);
		directId = id;
		return (state: "completed" | "failed" | "aborted") => {
			if (!running.has(id)) return false;
			refreshJournal(ctx);
			running.delete(id);
			directId = undefined;
			// A failing assertion is conclusive. A failed external writer is not.
			if ((state === "completed" || (tool === "proof_test" && state === "failed")) && record({ id, state }, ctx))
				return true;
			ctx.ui.notify(warning, "warning");
			return false;
		};
	}

	return {
		beginDirectAgy: (ctx: ExtensionContext) => beginDirect("agy", ctx),
		beginProofTest: (ctx: ExtensionContext) => beginDirect("proof_test", ctx),
		// A successful parent tool can still contain an interrupted external writer.
		requireReview(toolCallId: string) {
			const id = callKey(toolCallId);
			if (running.has(id)) uncertain.add(id);
		},
	};
}

// Both shell tools append a final status after command output, independently of the session signal.
export function shellInterrupted(result: AgentToolResult<unknown>): boolean {
	const status = result?.content?.at(-1);
	if (status?.type !== "text") return false;
	const text = status.text.trimEnd();
	const line = text.slice(text.lastIndexOf("\n") + 1);
	return /^Command (?:timed out|aborted|interrupted|cancelled|terminated without an exit code)\b/i.test(line);
}

function parseEntry(data: unknown): RecordEntry | undefined {
	if (!data || typeof data !== "object" || !("id" in data) || !("state" in data)) return;
	const { id, state } = data;
	if (typeof id !== "string" || !/^[a-f0-9]{24}$/.test(id)) return;
	if (state === "started" && "tool" in data && typeof data.tool === "string") {
		return { id, state, tool: knownTools.has(data.tool) ? data.tool : "other" };
	}
	if (state === "completed" || state === "failed" || state === "skipped" || state === "acknowledged") {
		return { id, state };
	}
}
