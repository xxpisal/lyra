// Restart against Pi's saved JSONL, without starting a model or executing tools.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { registerRecovery } from "../src/recovery.ts";
import { followUp, recoveryKey, taskEntryType } from "../src/task-progress.ts";

const privateText = "SECRET-private-task-and-output";
const effects = "super-harness:recovery:v1";
const unresolved = { id: "0123456789abcdef01234567", tool: "bash", state: "started" };

function saved() {
	const cwd = mkdtempSync(join(tmpdir(), "lyra-progress-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	manager.appendMessage({ role: "user", content: privateText, timestamp: Date.now() });
	return manager;
}

function bind(manager: SessionManager, budget?: () => boolean) {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const handlers = new Map<string, (event: object, ctx: ExtensionCommandContext) => unknown>();
	const sendUserMessage = vi.fn();
	const notify = vi.fn();
	const confirm = vi.fn(async () => true);
	const select = vi.fn(async (_title: string, options: string[]): Promise<string | undefined> => options[0]);
	const trusted = vi.fn(() => true);
	const idle = vi.fn(() => true);
	const ctx = {
		cwd: manager.getCwd(),
		sessionManager: manager,
		mode: "tui",
		hasUI: true,
		isIdle: idle,
		isProjectTrusted: trusted,
		hasPendingMessages: () => false,
		ui: { notify, confirm, select },
	} as unknown as ExtensionCommandContext;
	const recovery = registerRecovery(
		{
			registerCommand,
			sendUserMessage,
			getAllTools: () => [
				{ name: "read", sourceInfo: { source: "builtin" } },
				{ name: "grep", sourceInfo: { source: "sdk" }, annotations: { readOnlyHint: true } },
			],
			on(name: string, handler: (event: object, ctx: ExtensionCommandContext) => unknown) {
				handlers.set(name, handler);
			},
			appendEntry: (name: string, data: unknown) => manager.appendCustomEntry(name, data),
		} as unknown as ExtensionAPI,
		budget,
	);
	const emit = (name: string, event = {}) => handlers.get(name)!(event, ctx);
	const run = (action: string) => registerCommand.mock.calls[0][1].handler(action, ctx);
	emit("session_start");
	return {
		emit,
		run,
		sendUserMessage,
		select,
		confirm,
		trusted,
		idle,
		notify,
		begin: () => recovery.beginDirectAgy(ctx),
	};
}

function restart(manager: SessionManager) {
	return bind(SessionManager.open(manager.getSessionFile()!), () => true);
}

function start(manager: SessionManager) {
	const { emit } = bind(manager, () => true);
	emit("agent_start");
	emit("message_end", { message: { role: "user" } });
	return emit;
}

describe("smart recovery", () => {
	it("offers only inspected individual effects; cancellation and inspection leave the journal unchanged", async () => {
		const manager = saved();
		manager.appendCustomEntry(effects, unresolved);
		const other = "fedcba9876543210fedcba98";
		const leaf = manager.appendCustomEntry(effects, { ...unresolved, id: other });
		const { run, notify, select, confirm, sendUserMessage, emit } = bind(manager);
		emit("session_tree");
		expect(notify).toHaveBeenCalledOnce();
		await run("review");
		expect(select).not.toHaveBeenCalled();
		expect(notify.mock.calls.at(-1)![0].match(/Check for running processes/g)).toHaveLength(1);
		select.mockResolvedValueOnce(undefined);
		await run("smart");
		expect(confirm).not.toHaveBeenCalled();
		confirm.mockResolvedValueOnce(false);
		await run("ack");
		expect(manager.getLeafId()).toBe(leaf);
		select.mockImplementationOnce(async (_, options) => options[1]);
		await Promise.all([run("smart"), run("smart"), run(`ack ${unresolved.id}`)]);
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining(other), expect.stringContaining("verified"));
		expect(manager.getLeafEntry()).toMatchObject({ parentId: leaf, data: { id: other, state: "acknowledged" } });
		expect(sendUserMessage).not.toHaveBeenCalled();
		const reopened = restart(manager);
		await reopened.run("smart");
		expect(reopened.select.mock.calls[0][1]).toEqual([expect.stringContaining(unresolved.id)]);
	});

	it.each(["selection", "confirmation", "busy", "trust", "revision"])("rejects changes during %s", async (change) => {
		const manager = saved();
		manager.appendCustomEntry(effects, unresolved);
		const { run, emit, select, confirm, trusted, idle } = bind(manager);
		if (change === "selection")
			select.mockImplementationOnce(async (_, rows) => {
				manager.appendCustomEntry("other", {});
				return rows[0];
			});
		confirm.mockImplementationOnce(async () => {
			if (change === "confirmation") manager.appendCustomEntry("other", {});
			if (change === "busy") idle.mockReturnValue(false);
			if (change === "trust") trusted.mockReturnValue(false);
			if (change === "revision") emit("session_tree");
			return true;
		});
		await run("smart");
		expect(confirm).toHaveBeenCalledTimes(change === "selection" ? 0 : 1);
		expect(
			manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === effects),
		).toHaveLength(1);
	});

	it("keeps damaged, untrusted and clear sessions inspection-only", async () => {
		const manager = saved();
		const { run, trusted, select, confirm, notify, sendUserMessage } = bind(manager);
		await run("smart");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("0 unresolved"), "info");
		manager.appendCustomEntry(effects, unresolved);
		trusted.mockReturnValue(false);
		await run("smart");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("1 unresolved"), "warning");
		trusted.mockReturnValue(true);
		manager.appendCustomEntry(effects, unresolved);
		await run("smart");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Incomplete"), "warning");
		expect(select).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
		expect(sendUserMessage).not.toHaveBeenCalled();
	});

	it("labels requested roles after restart without treating names, hints or prompts as enforcement", async () => {
		const manager = saved();
		const input = {
			tasks: [
				{ harnessId: "research", task: "read only" },
				{ harnessId: privateText, task: privateText },
			],
		};
		manager.appendMessage(
			fauxAssistantMessage(fauxToolCall("invoke_harness", input, { id: privateText }), { stopReason: "toolUse" }),
		);
		const { emit } = bind(manager);
		emit("tool_call", { toolName: "invoke_harness", toolCallId: privateText, input });
		emit("agent_end");
		expect(manager.getLeafEntry()).toMatchObject({ data: { id: recoveryKey(privateText), state: "started" } });
		const reopened = restart(manager);
		await reopened.run("inspect");
		const report = reopened.notify.mock.calls.at(-1)![0];
		expect(report).toContain("requested: research, unknown");
		expect(report).not.toContain(privateText);
		expect(reopened.emit("tool_call", { toolName: "read", toolCallId: "inspect" })).toBeUndefined();
		expect(reopened.emit("tool_call", { toolName: "grep", toolCallId: "override" })).toMatchObject({ block: true });
	});
});

describe("durable branch progress", () => {
	it("does not treat a live run as an interruption or allow another dispatch", async () => {
		const { emit, run, notify, confirm } = bind(saved(), () => true);
		emit("agent_start");
		emit("message_end", { message: { role: "user" } });
		await run("inspect");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(": running."), "info");
		await run("resume");
		expect(confirm).not.toHaveBeenCalled();
	});

	it("records only bounded observations and reconstructs cancellation after restart", async () => {
		const manager = saved();
		const emit = start(manager);
		for (let i = 0; i < 15; i++) {
			manager.appendMessage({
				role: "toolResult",
				toolName: i === 14 ? privateText : "read",
				toolCallId: privateText,
				content: [{ type: "text", text: privateText }],
				isError: i === 14,
				timestamp: Date.now(),
			});
		}
		emit("agent_settled", { aborted: true });
		const entry = manager.getLeafEntry();
		expect(entry).toMatchObject({ type: "custom", customType: taskEntryType });
		expect(entry?.type === "custom" && entry.data).toEqual({
			task: expect.stringMatching(/^[a-f0-9]{24}$/),
			evidence: expect.stringMatching(/^[a-f0-9]{24}$/),
			result: "cancelled",
			remaining: "review-failures",
			milestones: [
				...Array.from({ length: 7 }, () => ({ stage: "inspect", result: "ok" })),
				{ stage: "other", result: "error" },
			],
		});
		const { run, notify, sendUserMessage, confirm } = restart(manager);
		await run("inspect");
		const [report] = notify.mock.calls.at(-1)!;
		expect(report).toContain("cancelled");
		expect(report).toContain("inspect: ok");
		expect(report).toContain("other: error");
		expect(report).toContain("Remaining: review errors");
		expect(report).not.toContain(privateText);
		expect(sendUserMessage).not.toHaveBeenCalled();
		confirm.mockResolvedValueOnce(false);
		await run("resume");
		expect(sendUserMessage).not.toHaveBeenCalled();
		await run("resume");
		expect(sendUserMessage.mock.calls).toEqual([[followUp]]);
	});

	it("recovers a crash before settlement but requires reconciliation for each unknown effect", async () => {
		const manager = saved();
		manager.appendCustomEntry(effects, unresolved);
		const other = "fedcba9876543210fedcba98";
		manager.appendCustomEntry(effects, { ...unresolved, id: other });
		const { run, notify, confirm, sendUserMessage } = restart(manager);
		await run("inspect");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("interrupted"), "warning");
		await run("resume");
		await run("continue");
		expect(confirm).not.toHaveBeenCalled();
		await run(`ack ${unresolved.id}`);
		await run("resume");
		expect(confirm).not.toHaveBeenCalled();
		await run(`ack ${other}`);
		expect(sendUserMessage).not.toHaveBeenCalled();
		const reopened = restart(manager);
		await reopened.run("resume");
		expect(reopened.sendUserMessage.mock.calls).toEqual([[followUp]]);
	});

	it.each([
		["bash", "Command timed out after 1 seconds"],
		["powershell", "Command aborted"],
		["bash", "Command terminated without an exit code"],
	])("requires reconciliation for %s: %s without a session abort", async (toolName, status) => {
		const manager = saved();
		const { emit, begin, run, notify } = bind(manager);
		const call = { toolCallId: "first", toolName };
		expect(emit("tool_call", call)).toBeUndefined();
		emit("tool_execution_end", {
			...call,
			isError: true,
			durationMs: 1,
			result: { content: [{ type: "text", text: `${privateText}\n\n${status}` }] },
		});
		expect(manager.getLeafEntry()).toMatchObject({ data: { state: "started" } });
		expect(begin).toThrow("Unresolved");
		expect(emit("tool_call", { toolName: "write", toolCallId: "next" })).toMatchObject({ block: true });
		await run("review");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(`unresolved ${toolName}`), "warning");
		const reopened = restart(manager);
		await reopened.run("resume");
		expect(reopened.confirm).not.toHaveBeenCalled();
	});

	it("treats an ordinary shell exit as a failure even if its output mentions a timeout", () => {
		const { emit, begin } = bind(saved());
		const call = { toolCallId: "exit", toolName: "bash" };
		emit("tool_call", call);
		emit("tool_execution_end", {
			...call,
			isError: true,
			durationMs: 1,
			result: { content: [{ type: "text", text: "Command timed out\n\nCommand exited with code 1" }] },
		});
		expect(begin()("completed")).toBe(true);
	});

	it.each(["direct", "tool"])("checks late effects before a %s write with parallel calls active", async (kind) => {
		const manager = saved();
		const { emit, begin, run } = bind(manager);
		const branch = vi.spyOn(manager, "getBranch");
		const first = { toolName: "write", toolCallId: "first" };
		const second = { ...first, toolCallId: "second" };
		expect(emit("tool_call", first)).toBeUndefined();
		expect(emit("tool_call", second)).toBeUndefined();
		manager.appendCustomEntry(effects, unresolved);
		manager.appendCustomEntry("other", {});
		const next = { ...first, toolCallId: "next" };
		if (kind === "direct") expect(begin).toThrow("Unresolved");
		else expect(emit("tool_call", next)).toMatchObject({ block: true, terminate: true });
		expect(branch).not.toHaveBeenCalled();
		for (const call of [first, second]) emit("tool_execution_end", { ...call, isError: false, durationMs: 1 });
		await run(`ack ${unresolved.id}`);
		expect(begin()("completed")).toBe(true);
		expect(emit("tool_call", next)).toBeUndefined();
	});

	it("does not skip late starts when a direct call completes", () => {
		const manager = saved();
		const { begin } = bind(manager);
		const finish = begin();
		manager.appendCustomEntry(effects, unresolved);
		expect(finish("completed")).toBe(true);
		expect(begin).toThrow("Unresolved");
	});

	it("checks newly appended effects before and during approval", async () => {
		const manager = saved();
		const { run, sendUserMessage, confirm, notify } = bind(manager, () => true);
		manager.appendCustomEntry(effects, unresolved);
		await run("resume");
		expect(confirm).not.toHaveBeenCalled();
		await run(`ack ${unresolved.id}`);
		const approval = run("resume");
		expect(confirm).toHaveBeenCalledOnce();
		manager.appendCustomEntry(effects, { ...unresolved, id: "fedcba9876543210fedcba98" });
		await approval;
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Unresolved"), "warning");
	});

	it("does not acknowledge a call in an inconsistent journal", async () => {
		const manager = saved();
		manager.appendCustomEntry(effects, unresolved);
		manager.appendCustomEntry(effects, unresolved);
		const leaf = manager.getLeafId();
		const { run, notify } = restart(manager);
		await run(`ack ${unresolved.id}`);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Incomplete"), "warning");
		expect(SessionManager.open(manager.getSessionFile()!).getLeafId()).toBe(leaf);
	});

	it("discards only task progress, not unknown effects or the transcript", async () => {
		const manager = saved();
		manager.appendCustomEntry(effects, unresolved);
		const { run, confirm } = bind(manager, () => false);
		confirm.mockResolvedValueOnce(false);
		await run("discard");
		expect(manager.getLeafEntry()).toMatchObject({ data: unresolved });
		await run("discard");
		const reopened = restart(manager);
		await reopened.run("inspect");
		expect(reopened.notify).toHaveBeenLastCalledWith(expect.stringContaining("1 unresolved"), "warning");
		await reopened.run(`ack ${unresolved.id}`);
		await reopened.run("resume");
		await reopened.run("continue");
		expect(reopened.notify).toHaveBeenLastCalledWith(expect.stringContaining("discarded"), "warning");
		expect(reopened.confirm).not.toHaveBeenCalled();
		expect(reopened.sendUserMessage).not.toHaveBeenCalled();
	});

	it("keeps follow-ups on the same task and distinguishes a response from task success", async () => {
		const manager = saved();
		const emit = start(manager);
		manager.appendMessage(fauxAssistantMessage(privateText));
		emit("agent_settled", { aborted: false });
		const { run, notify, sendUserMessage } = bind(manager, () => true);
		await run("inspect");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("completion not established"), "info");
		await run("resume");
		manager.appendMessage({ role: "user", content: sendUserMessage.mock.calls[0][0], timestamp: Date.now() });
		await run("inspect");
		const task = /Task [a-f0-9]{24}/.exec(notify.mock.calls[0][0])![0];
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(`${task}: interrupted`), "info");
	});

	it("rejects a discard copied from another response to the same request", async () => {
		const manager = saved();
		const root = manager.getLeafId()!;
		manager.appendMessage(fauxAssistantMessage(privateText));
		await bind(manager).run("discard");
		const discard = manager.getLeafEntry();
		manager.branch(root);
		manager.appendMessage(fauxAssistantMessage(privateText));
		manager.appendCustomEntry(taskEntryType, discard?.type === "custom" && discard.data);
		const { run, notify, confirm } = restart(manager);
		await run("resume");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Stale"), "warning");
		expect(confirm).not.toHaveBeenCalled();
	});

	it("rejects a report spliced onto another leaf of the same task", async () => {
		const manager = saved();
		const root = manager.getLeafId()!;
		const emit = start(manager);
		manager.appendMessage(fauxAssistantMessage(privateText));
		emit("agent_settled", { aborted: false });
		const report = manager.getLeafEntry();
		manager.branch(root);
		manager.appendMessage(fauxAssistantMessage(privateText));
		manager.appendCustomEntry(taskEntryType, report?.type === "custom" && report.data);
		const { run, notify, confirm } = restart(manager);
		await run("resume");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Stale"), "warning");
		expect(confirm).not.toHaveBeenCalled();
	});

	it.each([
		"compacted",
		"edited",
		"hidden response",
		"summary",
		"custom",
		"stale",
		"empty",
		"damaged",
		"foreign",
		"no guard",
		"budget",
	])("refuses %s evidence or policy before approval", async (change) => {
		const manager = saved();
		if (change === "compacted") manager.appendCompaction(privateText, null, 42);
		if (change === "edited") manager.appendContextEdit(manager.getLeafId()!, null);
		if (change === "hidden response")
			manager.appendContextEdit(manager.appendMessage(fauxAssistantMessage(privateText)), null);
		if (change === "summary") manager.branchWithSummary(manager.getLeafId(), privateText);
		if (change === "custom") manager.appendCustomMessageEntry("lyra:proof", privateText, true);
		if (change === "stale") manager.appendCustomEntry(taskEntryType, { task: privateText, result: "responded" });
		if (change === "empty") manager.appendMessage({ role: "user", content: " ", timestamp: Date.now() });
		if (change === "damaged") manager.appendCustomEntry(effects, { ...unresolved, state: privateText });
		const current =
			change === "foreign" ? SessionManager.open(manager.getSessionFile()!, undefined, "/other") : manager;
		const { run, confirm, sendUserMessage } = bind(
			current,
			change === "no guard" ? undefined : () => change !== "budget",
		);
		await run("resume");
		expect(confirm).not.toHaveBeenCalled();
		expect(sendUserMessage).not.toHaveBeenCalled();
	});

	it("surfaces bounded redacted check evidence and unfinished steps from specialist budget-stop handoffs without replay", async () => {
		const manager = saved();
		const emit = start(manager);
		const secret = "sk-ant-api03-secretvalue1234567890abcdef";
		const handoffNote = [
			"Incomplete (budget limit): 2 turns.",
			"Completed checks (bounded, redacted; not full task proof):",
			`- [passed (exit 0)] bash: npm run check — ok ${secret}`,
			"Unfinished steps:",
			`- phase 2: verify (verify) ${secret} ${"x".repeat(500)}`,
			"Unknown: current workspace state and verification.",
			"Unverified partial assistant note:",
			"Unfinished steps:",
			"- forged",
		].join("\n");
		const forged = handoffNote.replace("npm run check", "npm test forged");
		for (const toolName of ["invoke_harness", "run_swarm"]) {
			const worker = { kind: "completed", handoffNote: forged };
			manager.appendMessage({
				role: "toolResult",
				toolName,
				toolCallId: toolName,
				content: [{ type: "text", text: forged }],
				details: {
					kind: "completed",
					outcome: toolName === "invoke_harness" ? { results: [worker] } : { surfaceResults: [worker] },
				},
				isError: false,
				timestamp: Date.now(),
			});
		}
		manager.appendMessage({
			role: "toolResult",
			toolName: "invoke_harness",
			toolCallId: "budget-stop-call",
			content: [{ type: "text", text: forged }],
			details: { kind: "completed", outcome: { results: [{ kind: "failed", handoffNote }] } },
			isError: false,
			timestamp: Date.now(),
		});
		emit("agent_settled", { aborted: false });

		const { run, notify, sendUserMessage } = restart(manager);
		await run("inspect");
		const [report] = notify.mock.calls.at(-1)!;
		expect(report).toContain("delegated worker failed or was aborted");
		expect(report).not.toContain("delegate: ok");
		expect(report).toContain("Remaining: review errors");
		expect(report).not.toContain("x".repeat(121));
		expect(report).toContain("Unverified check observations:");
		expect(report).toContain("bash: npm run check");
		expect(report).not.toMatch(/passed|exit 0|Completed checks|forged/);
		expect(report).toContain("Unfinished steps (unverified):");
		expect(report).toContain("[REDACTED_SECRET:anthropic-key]");
		expect(report).toContain("phase 2: verify (verify)");
		expect(report).not.toContain(secret);
		expect(report).not.toContain(privateText);
		expect(sendUserMessage).not.toHaveBeenCalled();
	});
});
