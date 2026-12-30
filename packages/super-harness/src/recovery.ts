// Branch-local task progress and effect reconciliation. Never replay a call.
import { randomUUID } from "node:crypto";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BUILTIN_READONLY_TOOLS } from "./schema.ts";
import {
	recoveryKey as callKey,
	describeProgress,
	followUp,
	inspectionTools,
	requestedSpecialists,
	specialistLabels,
	taskEntryType,
	taskProgress,
} from "./task-progress.ts";

const entryType = "super-harness:recovery:v1";
const limit = 128;
const knownTools = new Map([
	["edit", "Edit file"],
	["write", "Write file"],
	["bash", "Bash command"],
	["powershell", "PowerShell command"],
	["invoke_harness", "Specialist task"],
	["agy", "External coding task"],
	["proof_test", "Proof test"],
	["run_swarm", "Specialist swarm"],
	["create_harness", "Create specialist"],
	["delete_harness", "Delete specialist"],
	["promote_harness", "Save specialist"],
	["record_decision", "Record decision"],
]);
const usage = "/recovery [smart | inspect | resume | discard | status | review | ack [<id>] | continue]";
const damaged = "Incomplete recovery journal. Verify the transcript and external state before starting a new session.";
const warning = "Unresolved tool effects. Verify external state before continuing. Use /recovery smart.";
const builtinInspections = new Set<string>(BUILTIN_READONLY_TOOLS);

function diagnostic(tool: string): string {
	switch (tool) {
		case "write":
		case "edit":
			return "Compare file contents and working tree changes.";
		case "bash":
		case "powershell":
		case "proof_test":
			return "Check for running processes, changed files and external effects.";
		case "invoke_harness":
		case "run_swarm":
		case "agy":
			return "Verify workers stopped and inspect their workspaces and external effects.";
		default:
			return "Compare the transcript with current local and external state.";
	}
}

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
export function registerRecovery(
	pi: ExtensionAPI,
	canContinue?: (ctx: ExtensionContext) => boolean,
	canInspectWithResearch?: () => boolean,
) {
	const pending = new Map<string, { tool: string; started: number; specialists?: string; inspection?: boolean }>();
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
	let warnedSession: string | undefined;
	let warnedDamage = false;
	const warned = new Set<string>();

	function warnOnce(ctx: ExtensionContext) {
		const session = ctx.sessionManager.getSessionId();
		if (session !== warnedSession) {
			warnedSession = session;
			warned.clear();
			warnedDamage = false;
		}
		for (const id of warned) if (!pending.has(id)) warned.delete(id);
		let changed = incomplete && !warnedDamage;
		warnedDamage = incomplete;
		for (const id of pending.keys()) {
			if (running.has(id) || warned.has(id)) continue;
			changed ||= !warned.size;
			warned.add(id);
		}
		if (changed) ctx.ui.notify(incomplete ? damaged : warning, "warning");
	}

	// A same-name SDK/extension override is not Pi's built-in reader. Our inspection tools
	// share the recovery command's source object. Neither annotations nor roles prove safety.
	function provenInspection(name: string) {
		if (!inspectionTools.has(name)) return false;
		return trustedTool(name);
	}

	function trustedTool(name: string) {
		const tool = pi.getAllTools().find((item) => item.name === name);
		if (!tool || tool.reachesTools) return false;
		if (builtinInspections.has(name)) return tool.sourceInfo.source === "builtin";
		return pi.getCommands().some((command) => command.name === "recovery" && command.sourceInfo === tool.sourceInfo);
	}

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
		warned.delete(id);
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
		warnOnce(ctx);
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

	// A live call owns its entry until settlement. Only abandoned or damaged entries need review.
	function hasUnresolved(ctx: ExtensionContext): boolean {
		refreshJournal(ctx);
		return incomplete || pending.size > running.size;
	}

	pi.on("session_start", (_, ctx) => restore(ctx));
	pi.on("session_tree", (_, ctx) => restore(ctx));

	// A parallel duplicate can fail validation before tool_call. Its skipped end must not close the original.
	pi.on("tool_execution_start", (event) => {
		if (!running.size || provenInspection(event.toolName)) return;
		const id = callKey(event.toolCallId);
		const duplicates = running.get(id);
		if (duplicates !== undefined) running.set(id, duplicates + 1);
	});

	pi.on("tool_call", (event, ctx) => {
		if (provenInspection(event.toolName)) return;
		const blocked = hasUnresolved(ctx);
		// Only a fresh single call can use this path. The runner rechecks the actual
		// binding after queueing. Never infer safety from old journal labels.
		const inspection =
			!incomplete &&
			event.toolName === "invoke_harness" &&
			event.input.harnessId === "research" &&
			event.input.task &&
			Object.keys(event.input).every((key) => key === "harnessId" || key === "task") &&
			canInspectWithResearch?.() === true &&
			trustedTool(event.toolName);
		if (blocked && !inspection) return { block: true, terminate: true, reason: incomplete ? damaged : warning };
		const id = callKey(event.toolCallId);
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
		if (tool === "invoke_harness" || tool === "run_swarm") {
			pending.get(id)!.specialists = requestedSpecialists(tool, event.input);
		}
		if (inspection) pending.get(id)!.inspection = true;
		running.set(id, 0);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!running.size) return;
		const id = callKey(event.toolCallId);
		const duplicates = running.get(id);
		if (duplicates === undefined || provenInspection(event.toolName)) return;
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
		const abortedEffect = ctx.signal?.aborted && !pending.get(id)?.inspection;
		if (uncertain.delete(id) || abortedEffect || interrupted || !record({ id, state }, ctx)) {
			warnOnce(ctx);
		}
	});

	pi.on("agent_end", (_, ctx) => {
		// A background slash command outlives unrelated agent turns.
		if (running.size === (directId ? 1 : 0)) return;
		for (const id of running.keys()) {
			if (id === directId) continue;
			running.delete(id);
			if (pending.get(id)?.inspection && !uncertain.has(id) && !incomplete) {
				refreshJournal(ctx);
				if (!incomplete) record({ id, state: "failed" }, ctx);
			}
		}
		uncertain.clear();
		warnOnce(ctx);
	});

	function canAcknowledge(ctx: ExtensionContext) {
		if (incomplete) {
			ctx.ui.notify(damaged, "warning");
			return false;
		}
		if (
			!ctx.isIdle() ||
			running.size ||
			userRun ||
			ctx.hasPendingMessages() ||
			(queuedAt !== undefined && Date.now() - queuedAt < 30_000)
		) {
			ctx.ui.notify("Wait for execution to finish before acknowledging effects.", "warning");
			return false;
		}
		return true;
	}

	function acknowledge(id: string, ctx: ExtensionContext) {
		if (!canAcknowledge(ctx)) return;
		if (!pending.has(id)) {
			ctx.ui.notify("No such unresolved call on this branch. Use /recovery review.", "warning");
		} else if (!record({ id, state: "acknowledged" }, ctx)) {
			ctx.ui.notify("Cannot save acknowledgement. Check session storage.", "warning");
		} else {
			const next = pending.size ? " Use /recovery smart for the next effect." : "";
			ctx.ui.notify(`Acknowledged ${id}. Nothing replayed. ${pending.size} unresolved.${next}`, "info");
		}
	}

	async function chooseEffect(rows: Map<string, string>, ctx: ExtensionContext) {
		if (confirming || !canAcknowledge(ctx)) return;
		const { cwd, sessionManager } = ctx;
		const session = sessionManager.getSessionId();
		const leaf = sessionManager.getLeafId();
		const before = revision;
		function current() {
			if (
				before !== revision ||
				cwd !== ctx.cwd ||
				session !== ctx.sessionManager.getSessionId() ||
				leaf !== ctx.sessionManager.getLeafId() ||
				ctx.sessionManager.getHeader()?.cwd !== cwd ||
				ctx.mode !== "tui" ||
				!ctx.hasUI ||
				!ctx.isProjectTrusted()
			) {
				ctx.ui.notify("Session or branch changed. Inspect effects again.", "warning");
				return false;
			}
			return canAcknowledge(ctx);
		}
		confirming = true;
		try {
			const row = await ctx.ui.select("Select one effect you inspected, or cancel to check state first", [
				...rows.keys(),
			]);
			const id = row && rows.get(row);
			if (!id || !current()) return;
			const call = pending.get(id);
			if (!call) return;
			const prompt = `${diagnostic(call.tool)}\nConfirm only if you verified this effect. This records review only; it does not replay, undo or resume work.`;
			if (!(await ctx.ui.confirm(`Acknowledge ${row}?`, prompt)) || !current()) return;
			acknowledge(id, ctx);
		} finally {
			confirming = false;
		}
	}

	pi.registerCommand("recovery", {
		description: `Review task progress and tool effects without replay: ${usage}`,
		async handler(args, ctx) {
			const action = args.trim();
			if (action === "continue" || action === "resume") return confirmTask("resume", ctx);
			if (action === "discard") return confirmTask(action, ctx);
			refreshJournal(ctx);
			const ack = /^ack\s+([a-f0-9]{24})$/.exec(action);
			if (ack) {
				if (!confirming) acknowledge(ack[1], ctx);
				return;
			}
			const interactive = action === "smart" || action === "ack";
			if (!interactive && action && action !== "status" && action !== "review" && action !== "inspect") {
				ctx.ui.notify(`Usage: ${usage}`, "warning");
				return;
			}
			const unresolved = pending.size - running.size;
			const branch = ctx.sessionManager.getBranch();
			const outcomes = [...recent].slice(-5);
			const labels = specialistLabels(branch, new Map<string, { tool: string }>([...pending, ...outcomes]));
			const rows = new Map<string, string>();
			const checks = new Set<string>();
			const lines = [
				`Recovery on this branch: ${unresolved} unresolved, ${running.size} running. No automatic replay.`,
			];
			for (const [id, { tool, started, specialists }] of pending) {
				const time = Number.isFinite(started) ? new Date(started).toISOString() : "unknown time";
				const names = specialists || labels.get(id);
				const detail = names ? ` (requested: ${names})` : "";
				lines.push(`${running.has(id) ? "running" : "unresolved"} ${tool}${detail} ${time} ${id}`);
				if (!running.has(id)) {
					const label = knownTools.get(tool) ?? "Unknown tool";
					rows.set(`${rows.size + 1}. ${label}${detail} · ${time} · ${id}`, id);
					checks.add(diagnostic(tool));
				}
			}
			if (
				interactive &&
				unresolved &&
				!incomplete &&
				!running.size &&
				ctx.mode === "tui" &&
				ctx.hasUI &&
				ctx.isProjectTrusted() &&
				ctx.sessionManager.getHeader()?.cwd === ctx.cwd
			) {
				return chooseEffect(rows, ctx);
			}
			lines.push(...checks);
			if (unresolved && !incomplete)
				lines.push("Once idle, use /recovery smart in a trusted TUI or /recovery ack <id> for each verified call.");
			for (const [id, { tool, state }] of outcomes) {
				const names = labels.get(id);
				lines.push(`${state} ${tool} ${id}${names ? ` (requested: ${names})` : ""}`);
			}
			if (incomplete) lines.push(damaged);
			lines.push(describeProgress(taskProgress(branch), userRun ? "active" : "idle"));
			ctx.ui.notify(lines.join("\n"), unresolved || incomplete ? "warning" : "info");
		},
	});

	// Slash commands do not emit tool_call or tool_execution_end.
	function beginDirect(tool: "agy" | "proof_test", ctx: ExtensionContext) {
		if (directId) throw new Error("Another direct command is running.");
		if (hasUnresolved(ctx)) throw new Error(incomplete ? damaged : warning);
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
			warnOnce(ctx);
			return false;
		};
	}

	return {
		hasUnresolved,
		isResearchInspection: (toolCallId: string) => pending.get(callKey(toolCallId))?.inspection === true,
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
