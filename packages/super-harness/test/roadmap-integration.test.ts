import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DefaultResourceLoader,
	type ExtensionCommandContext,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { expect, it, onTestFinished, vi } from "vitest";
import { createSuperHarnessExtension } from "../src/extension.ts";
import { SubHarnessRunner } from "../src/runner.ts";

async function setup() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "lyra-roadmap-")));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "repo");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	execFileSync("git", ["init", "-q", cwd]);
	const settingsManager = SettingsManager.inMemory();
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noPromptTemplates: true,
		noThemes: true,
		noSkills: true,
		extensionFactories: [createSuperHarnessExtension({ cwd, agentDir, settingsManager, commandMenus: true })],
	});
	await loader.reload();
	const { extensions, runtime, errors } = loader.getExtensions();
	expect(errors).toEqual([]);
	const extension = extensions[0];
	runtime.getThinkingLevel = () => "off";
	runtime.getActiveTools = () => ["invoke_harness"];
	const ui = {
		confirm: vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true),
		notify: vi.fn(),
		select: vi.fn(),
		setWidget: vi.fn(),
		setStatus: vi.fn(),
	};
	const ctx = {
		cwd,
		mode: "tui",
		hasUI: true,
		ui,
		sessionManager: SessionManager.inMemory(cwd),
	} as unknown as ExtensionCommandContext;
	const run = (name: string, args = "") => extension.commands.get(name)!.handler(args, ctx);
	async function emit(type: string, fields = {}) {
		for (const handler of extension.handlers.get(type) ?? []) await handler({ type, ...fields }, ctx);
	}
	let closing: Promise<void> | undefined;
	const shutdown = () => {
		closing ??= emit("session_shutdown", { reason: "quit" });
		return closing;
	};
	onTestFinished(shutdown);
	return { cwd, ui, run, emit, shutdown, commands: [...extension.commands.keys()] };
}

it("routes approved tasks to built-in research, displays live activity and retires the handler on shutdown", async () => {
	const { ui, run, commands, shutdown } = await setup();
	expect(commands).toEqual(
		expect.arrayContaining([
			"appearance",
			"tasks",
			"dashboard",
			"changes",
			"recovery",
			"workspaces",
			"performance",
			"memory",
		]),
	);
	const task = { harnessId: "research", task: "Trace configuration loading" };
	const runner = vi.spyOn(SubHarnessRunner.prototype, "execute");
	onTestFinished(() => runner.mockRestore());
	runner.mockImplementation(async (_, options) => {
		options?.onEvent?.({ kind: "start", ...task, activityRunId: "worker" });
		options?.onActivity?.({ kind: "start", harnessId: "research", id: "worker:1", tool: "read", args: {} });
		const signal = options?.signal;
		if (!signal) throw new Error("Missing task signal");
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		throw signal.reason;
	});
	let widget: Component | undefined;
	ui.setWidget.mockImplementation((_key: string, factory?: () => Component) => {
		widget = factory?.();
	});
	await run("dashboard", "show");
	await run("tasks", `start ${task.task}`);
	const signal = ui.confirm.mock.calls[0][2]?.signal;
	expect(signal?.aborted).toBe(false);
	expect(runner).toHaveBeenCalledWith({ kind: "single", task }, expect.objectContaining({ signal }));
	expect(ui.setWidget).toHaveBeenLastCalledWith("lyra-dashboard", expect.any(Function));
	expect(widget?.render(80)).toEqual([
		expect.stringContaining("Lyra · idle"),
		expect.stringContaining("Live session · 1 worker · 1 tool ·"),
		expect.stringContaining("research · running · read"),
	]);
	ui.notify.mockClear();
	await shutdown();
	expect(signal?.aborted).toBe(true);
	expect(ui.setWidget).toHaveBeenLastCalledWith("lyra-dashboard", undefined);
	await run("tasks", "start Stale request");
	expect(ui.confirm).toHaveBeenCalledTimes(1);
	expect(runner).toHaveBeenCalledTimes(1);
	expect(ui.notify).not.toHaveBeenCalled();
});

it("offers a direct write in /changes only after the agent turn ends", async () => {
	const { cwd, emit, run, ui } = await setup();
	const call = { toolCallId: "write-1", toolName: "write" };
	const args = { path: "notes.txt", content: "verified\n" };
	await emit("tool_execution_start", { ...call, args });
	writeFileSync(join(cwd, args.path), args.content);
	await emit("tool_execution_end", { ...call, result: { content: [] }, isError: false });
	await run("changes");
	expect(ui.select).not.toHaveBeenCalled();
	await emit("agent_end", { messages: [] });
	await run("changes");
	expect(ui.select).toHaveBeenCalledWith("Review changes", expect.arrayContaining([args.path]));
});
