// Exercise confirmation races without starting a model turn.
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerRecovery } from "../src/recovery.ts";

function setup() {
	const sendUserMessage = vi.fn();
	const confirm = vi.fn(async () => true);
	const allowed = vi.fn(() => true);
	const branch = [{ type: "message", id: "task", message: { role: "user", content: "private task" } }];
	const leaf = vi.fn(() => "leaf");
	const ctx = {
		mode: "tui",
		cwd: "/repo",
		hasUI: true,
		isProjectTrusted: vi.fn(() => true),
		isIdle: vi.fn(() => true),
		hasPendingMessages: vi.fn(() => false),
		ui: { confirm, notify: vi.fn() },
		sessionManager: {
			getBranch: () => branch,
			buildContextEntries: () => branch,
			getSessionId: () => "session",
			getSessionFile: () => "/sessions/test.jsonl",
			getHeader: () => ({ cwd: "/repo" }),
			getLeafId: leaf,
		},
	};
	let command: RegisteredCommand;
	let start!: () => void;
	const pi = {
		sendUserMessage,
		appendEntry: vi.fn(),
		on(name: string, listener: () => void) {
			if (name === "agent_start") start = listener;
		},
		registerCommand(_name: string, registered: RegisteredCommand) {
			command = registered;
		},
	};
	const recovery = registerRecovery(pi as unknown as ExtensionAPI, allowed);
	const context = ctx as unknown as ExtensionCommandContext;
	return {
		ctx,
		allowed,
		branch,
		leaf,
		confirm,
		sendUserMessage,
		start,
		begin: () => recovery.beginDirectAgy(context),
		run: () => command.handler("continue", context),
	};
}

describe("/recovery continue", () => {
	it("sends only the confirmed fixed message once until agent_start", async () => {
		const { run, confirm, sendUserMessage, start } = setup();
		await Promise.all([run(), run()]);
		expect(confirm).toHaveBeenCalledOnce();
		await run();
		expect(sendUserMessage).toHaveBeenCalledTimes(1);
		const [message] = sendUserMessage.mock.calls[0];
		expect(message).toContain("Do not replay");
		expect(message).not.toContain("private task");
		expect(confirm).toHaveBeenCalledWith(expect.any(String), message);
		start();
		await run();
		expect(sendUserMessage.mock.calls).toEqual([[message], [message]]);
	});

	it("allows a fresh confirmation after a dropped dispatch", async () => {
		const { run, sendUserMessage, confirm } = setup();
		const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
		try {
			await run();
			await run();
			expect(sendUserMessage).toHaveBeenCalledTimes(1);
			clock.mockReturnValue(32000);
			await run();
			expect(confirm).toHaveBeenCalledTimes(2);
			expect(sendUserMessage).toHaveBeenCalledTimes(2);
		} finally {
			clock.mockRestore();
		}
	});

	it("requires a TUI, a task and confirmation", async () => {
		const { ctx, run, branch, confirm, sendUserMessage } = setup();
		ctx.mode = "rpc";
		await run();
		ctx.mode = "tui";
		confirm.mockResolvedValueOnce(false);
		await run();
		branch.length = 0;
		await run();
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(sendUserMessage).not.toHaveBeenCalled();
	});

	it("blocks active and unresolved direct calls", async () => {
		const { run, begin, confirm, sendUserMessage } = setup();
		const finish = begin();
		await run();
		finish("aborted");
		await run();
		expect(confirm).not.toHaveBeenCalled();
		expect(sendUserMessage).not.toHaveBeenCalled();
	});

	it.each(["branch", "task", "busy", "pending", "guard", "trust", "cwd", "call"])(
		"rechecks %s after confirmation",
		async (change) => {
			const { run, ctx, branch, leaf, allowed, begin, sendUserMessage, confirm } = setup();
			const request = run();
			expect(confirm).toHaveBeenCalledOnce();
			if (change === "branch") leaf.mockReturnValue("other");
			if (change === "task") branch[0].id = "other";
			if (change === "busy") ctx.isIdle.mockReturnValue(false);
			if (change === "pending") ctx.hasPendingMessages.mockReturnValue(true);
			if (change === "guard") allowed.mockReturnValue(false);
			if (change === "trust") ctx.isProjectTrusted.mockReturnValue(false);
			if (change === "cwd") ctx.cwd = "/other";
			if (change === "call") begin();
			await request;
			expect(sendUserMessage).not.toHaveBeenCalled();
		},
	);
});
