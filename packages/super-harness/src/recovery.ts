// Branch-local recovery for potentially side-effecting Pi tool calls. Never replay a call.
import { createHash, randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BUILTIN_READONLY_TOOLS } from "./schema.ts";

const entryType = "super-harness:recovery:v1";
const limit = 128;
const readOnly = new Set<string>([
	...BUILTIN_READONLY_TOOLS,
	"get_feature_map",
	"list_harnesses",
	"audit_harnesses",
	"check_statechart",
]);
const knownTools = new Set([
	"edit",
	"write",
	"bash",
	"powershell",
	"invoke_harness",
	"agy",
	"run_swarm",
	"create_harness",
	"delete_harness",
	"promote_harness",
	"record_decision",
]);
const usage = "/recovery [status | review | ack <id> | continue]";
const followUp =
	"Continue the last user task on this branch. Review the transcript and verify current state first. Do not replay interrupted calls or repeat side effects. If uncertain, stop and ask me. Respect all existing budgets and permissions.";
const warning = "Unresolved tool effects. Verify external state before continuing. Use /recovery review.";

type Outcome = "completed" | "failed" | "skipped" | "acknowledged";
type RecordEntry = { id: string; state: "started"; tool: string } | { id: string; state: Outcome };

/** Register after permission checks so rejected requests are not journaled as attempts. */
export function registerRecovery(pi: ExtensionAPI, canContinue?: (ctx: ExtensionContext) => boolean) {
	const pending = new Map<string, { tool: string; started: number }>();
	const recent = new Map<string, { tool: string; state: Outcome }>();
	// Only calls admitted in this run can finish. A rejected duplicate also emits an execution end.
	const running = new Map<string, number>();
	const uncertain = new Set<string>();
	let directId: string | undefined;
	let queuedAt: number | undefined;
	let revision = 0;

	pi.on("agent_start", () => {
		queuedAt = undefined;
		revision++;
	});

	function continuationTask(ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			ctx.ui.notify("Continue requires the interactive TUI.", "warning");
			return;
		}
		// Pi reports asynchronous submission errors outside this handler. A later explicit,
		// confirmed retry is possible if no run started and no message is pending.
		if (
			(queuedAt !== undefined && Date.now() - queuedAt < 30_000) ||
			!ctx.isIdle() ||
			ctx.hasPendingMessages() ||
			running.size ||
			(canContinue && !canContinue(ctx))
		) {
			ctx.ui.notify("Cannot continue now. Wait for pending work to finish.", "warning");
			return;
		}
		if (pending.size) {
			ctx.ui.notify(warning, "warning");
			return;
		}
		const task = ctx.sessionManager.getBranch().findLast((entry) => {
			if (entry.type !== "message" || entry.message.role !== "user") return false;
			const { content } = entry.message;
			const text =
				typeof content === "string"
					? content
					: content.map((part) => (part.type === "text" ? part.text : "")).join("");
			return text.trim() !== "" && text.trim() !== followUp;
		});
		if (!task) ctx.ui.notify("No user task on this branch.", "warning");
		return task?.id;
	}

	async function continueTask(ctx: ExtensionContext) {
		const task = continuationTask(ctx);
		if (!task) return;
		const { sessionManager } = ctx;
		const session = sessionManager.getSessionId();
		const leaf = sessionManager.getLeafId();
		const before = revision;
		if (!(await ctx.ui.confirm("Continue the last user task?", followUp))) return;
		const current = continuationTask(ctx);
		if (!current) return;
		if (
			before !== revision ||
			session !== ctx.sessionManager.getSessionId() ||
			leaf !== ctx.sessionManager.getLeafId() ||
			task !== current
		) {
			ctx.ui.notify("Branch or task changed. Review it before continuing.", "warning");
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
			}
			return;
		}
		const call = pending.get(id);
		if (!call) return;
		pending.delete(id);
		recent.set(id, { tool: call.tool, state });
		if (recent.size > limit) recent.delete(recent.keys().next().value!);
	}

	function record(entry: RecordEntry): boolean {
		try {
			pi.appendEntry(entryType, entry);
		} catch {
			return false;
		}
		apply(entry, Date.now());
		return true;
	}

	function restore(ctx: ExtensionContext): void {
		revision++;
		pending.clear();
		recent.clear();
		uncertain.clear();
		directId = undefined;
		running.clear();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== entryType) continue;
			const parsed = parseEntry(entry.data);
			if (parsed) apply(parsed, Date.parse(entry.timestamp));
		}
		if (pending.size) ctx.ui.notify(warning, "warning");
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

	pi.on("tool_call", (event) => {
		if (readOnly.has(event.toolName)) return;
		const id = callKey(event.toolCallId);
		if (pending.size > running.size) return { block: true, terminate: true, reason: warning };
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
		if (!record({ id, tool, state: "started" })) {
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
		running.delete(id);
		// An abort or failed journal write leaves the durable start unresolved. Warn once per batch.
		const state = skipped ? "skipped" : event.isError ? "failed" : "completed";
		if (uncertain.delete(id) || ctx.signal?.aborted || !record({ id, state })) {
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
		description: `Review interrupted tools without replaying them: ${usage}`,
		async handler(args, ctx) {
			const action = args.trim();
			if (action === "continue") return continueTask(ctx);
			const ack = /^ack\s+([a-f0-9]{24})$/.exec(action);
			if (ack) {
				const id = ack[1];
				if (!ctx.isIdle() || running.size) {
					ctx.ui.notify("Wait for execution to finish before acknowledging effects.", "warning");
				} else if (!pending.has(id)) {
					ctx.ui.notify("No such unresolved call on this branch. Use /recovery review.", "warning");
				} else if (!record({ id, state: "acknowledged" })) {
					ctx.ui.notify("Cannot save acknowledgement. Check session storage.", "warning");
				} else {
					ctx.ui.notify(`Acknowledged ${id}. Nothing replayed. ${pending.size} unresolved.`, "info");
				}
				return;
			}
			if (action && action !== "status" && action !== "review") {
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
			ctx.ui.notify(lines.join("\n"), unresolved ? "warning" : "info");
		},
	});

	// Slash commands do not emit tool_call or tool_execution_end. Journal direct AGY explicitly.
	function beginDirectAgy(ctx: ExtensionContext) {
		if (pending.size > running.size) throw new Error(warning);
		const id = callKey(randomUUID());
		if (pending.size >= limit || !record({ id, tool: "agy", state: "started" })) {
			throw new Error("Cannot journal AGY. Check /recovery and session storage.");
		}
		running.set(id, 0);
		directId = id;
		return (state: "completed" | "failed" | "aborted") => {
			if (!running.delete(id)) return;
			directId = undefined;
			if (state !== "completed" || !record({ id, state })) ctx.ui.notify(warning, "warning");
		};
	}

	return {
		beginDirectAgy,
		// A successful parent tool can still contain an interrupted external writer.
		requireReview(toolCallId: string) {
			const id = callKey(toolCallId);
			if (running.has(id)) uncertain.add(id);
		},
	};
}

// Provider identifiers and custom tool names may contain arbitrary text. Keep only opaque keys and fixed labels.
function callKey(toolCallId: string): string {
	return createHash("sha256").update(toolCallId).digest("hex").slice(0, 24);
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
