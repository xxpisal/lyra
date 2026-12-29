// Exercise background command lifecycle without a model or a foreground agent.
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { BackgroundTasks } from "../src/background.ts";

function setup() {
	let handler!: RegisteredCommand["handler"];
	let shutdown!: () => Promise<void>;
	const run = vi.fn<ConstructorParameters<typeof BackgroundTasks>[1]>().mockResolvedValue("answer");
	const pi = {
		registerCommand(name: string, command: RegisteredCommand) {
			expect(name).toBe("tasks");
			handler = command.handler;
		},
		on(name: string, callback: () => Promise<void>) {
			expect(name).toBe("session_shutdown");
			shutdown = callback;
		},
		sendUserMessage: vi.fn(),
	};
	const tasks = new BackgroundTasks(pi as unknown as ExtensionAPI, run);
	const ui = { confirm: vi.fn().mockResolvedValue(true), notify: vi.fn() };
	const invoke = (args: string, mode = "tui", hasUI = true) =>
		handler(args, { mode, hasUI, ui } as unknown as ExtensionCommandContext);
	return { tasks, invoke, ui, shutdown, run, pi };
}

const secret = `ghp_${"a".repeat(36)}`;

describe("BackgroundTasks", () => {
	it("requires an explicit safe goal and TUI approval", async () => {
		const { invoke, ui, run, tasks } = setup();
		await invoke("start search", "rpc");
		await invoke("start search", "tui", false);
		for (const arg of ["start", "start a\u001bb", `start ${secret}`, "start a\nb", "show 1 extra"]) await invoke(arg);
		expect(ui.confirm).not.toHaveBeenCalled();
		ui.confirm.mockResolvedValue(false);
		await invoke("start search");
		expect(ui.confirm.mock.calls[0][1]).toContain("search");
		expect(run).not.toHaveBeenCalled();
		expect(tasks.busy()).toBe(false);
	});

	it("returns before research finishes, reserves one slot through cancellation and never starts chat", async () => {
		const { invoke, tasks, run, ui, pi } = setup();
		const work = Promise.withResolvers<string>();
		run.mockReturnValueOnce(work.promise);
		const first = invoke("start find references");
		await invoke("start duplicate");
		await first;
		expect(ui.confirm).toHaveBeenCalledTimes(1);
		const [goal, ctx, signal] = run.mock.calls[0];
		expect(goal).toBe("find references");
		expect(ctx.ui).toBe(ui);
		await invoke("cancel 2");
		expect(signal.aborted).toBe(false);
		await invoke("cancel 1");
		expect(signal.aborted).toBe(true);
		await invoke("start too early");
		expect(tasks.busy()).toBe(true);
		expect(run).toHaveBeenCalledTimes(1);
		work.resolve("stale");
		await work.promise;
		expect(tasks.busy()).toBe(false);
		await invoke("show 1");
		expect(ui.notify.mock.lastCall?.[0]).toContain("cancelled");
		expect(ui.notify.mock.lastCall?.[0]).not.toContain("stale");
		expect(pi.sendUserMessage).not.toHaveBeenCalled();
	});

	it("shows bounded sanitized results only on request and evicts old records", async () => {
		const { invoke, run, ui } = setup();
		run.mockResolvedValueOnce(`\u001b[31mreport\u202e ${secret}\n${"x".repeat(20000)}`);
		await invoke("start research");
		await invoke("");
		expect(ui.notify.mock.lastCall?.[0]).toContain("completed");
		expect(ui.notify.mock.lastCall?.[0]).not.toContain("report");
		await invoke("show 1");
		const result = ui.notify.mock.lastCall?.[0];
		expect(result).toContain("report");
		expect(result).not.toContain(secret);
		expect(result).not.toMatch(/[\u001b\u202e]/u);
		expect(result).toContain("[truncated]");
		for (let i = 0; i < 20; i++) await invoke(`start next ${i}`);
		await invoke("show 1");
		expect(ui.notify.mock.lastCall?.[0]).toContain("Unknown");
		await invoke("list");
		expect(ui.notify.mock.lastCall?.[0]).toContain("#21");
	});

	it("contains runner failures without exposing private errors", async () => {
		const { invoke, run, ui, tasks } = setup();
		run.mockRejectedValueOnce(new Error("private"));
		await invoke("start search");
		await invoke("show 1");
		expect(ui.notify.mock.lastCall?.[0]).toContain("failed");
		expect(ui.notify.mock.lastCall?.[0]).not.toContain("private");
		expect(tasks.busy()).toBe(false);
	});

	it("invalidates late approval", async () => {
		const { invoke, ui, run, shutdown } = setup();
		const approval = Promise.withResolvers<boolean>();
		ui.confirm.mockReturnValue(approval.promise);
		const command = invoke("start search");
		await shutdown();
		approval.resolve(true);
		await command;
		expect(run).not.toHaveBeenCalled();
		expect(ui.notify).not.toHaveBeenCalled();
	});

	it("aborts and drains on shutdown without posting late results", async () => {
		const { invoke, run, ui, shutdown, tasks } = setup();
		const work = Promise.withResolvers<string>();
		run.mockReturnValue(work.promise);
		await invoke("start search");
		ui.notify.mockClear();
		const drained = vi.fn();
		const closing = shutdown().then(drained);
		expect(run.mock.calls[0][2].aborted).toBe(true);
		await Promise.resolve();
		expect(drained).not.toHaveBeenCalled();
		work.resolve("late");
		await closing;
		expect(tasks.busy()).toBe(false);
		expect(ui.notify).not.toHaveBeenCalled();
	});
});
