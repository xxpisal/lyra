// Dashboard tests use a fake listener so no network port is opened.
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { type Component, getTerminalColorMode, parseColor, styleText, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Dashboard } from "../src/dashboard.ts";

const server = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock("../src/dashboard-web.ts", () => ({
	DashboardServer: class {
		start = server.start;
		stop = server.stop;
	},
}));

function setup() {
	let handler: RegisteredCommand["handler"];
	const listeners = new Map<string, (event: object, ctx: object) => void | Promise<void>>();
	const getEntries = vi.fn<() => object[]>(() => []);
	const emit = (type: string, fields = {}) =>
		listeners.get(type)!({ type, ...fields }, { sessionManager: { getEntries } });
	const shutdown = () => emit("session_shutdown");
	const dashboard = new Dashboard({
		registerCommand(name: string, command: RegisteredCommand) {
			expect(name).toBe("dashboard");
			handler = command.handler;
		},
		on(name: string, callback: (event: object, ctx: object) => void | Promise<void>) {
			listeners.set(name, callback);
		},
	} as unknown as ExtensionAPI);
	let widget: Component | undefined;
	const setWidget = vi.fn((_key: string, factory?: () => Component) => {
		widget = factory?.();
	});
	const ui = { setWidget, confirm: vi.fn(), notify: vi.fn() };
	const render = (width = 80) => widget!.render(width);
	const invoke = (action: string, mode = "tui", hasUI = true) =>
		handler(action, { mode, hasUI, ui } as unknown as ExtensionCommandContext);
	const start = (activityRunId: string, harnessId = "coding") =>
		dashboard.event({ kind: "start", activityRunId, harnessId, task: "private task" });
	const done = (activityRunId: string) =>
		dashboard.event({
			kind: "done",
			activityRunId,
			result: {
				kind: "completed",
				harnessId: "coding",
				task: "private",
				output: "private",
				handoffNote: "private",
				turns: 1,
				usage: { totalTokens: 17, input: 10, output: 7, cacheRead: 0, cacheWrite: 0, cost: 0.02 },
			},
		});
	return { dashboard, start, done, invoke, ui, shutdown, emit, getEntries, render };
}

const assistant = {
	role: "assistant",
	content: [{ type: "toolCall", name: "read", arguments: { path: "private" } }],
	usage: { totalTokens: 70, input: 20, output: 10, cacheRead: 5, cacheWrite: 5, cost: { total: 0.125 } },
};

describe("Dashboard", () => {
	it("keeps Lyra and session visible when idle and tracks overlapping tools without exposing arguments", async () => {
		const { dashboard, emit, invoke, ui, shutdown, render } = setup();
		const idle = dashboard.snapshot();
		expect(idle).toEqual({
			main: { agent: "Lyra", state: "idle", tool: "", tools: 0, elapsedMs: 0, tokens: 0, cost: 0 },
			workers: [],
			session: { workers: 0, tools: 0, tokens: 0, cost: 0 },
		});
		await invoke("show");
		expect(ui.setWidget).toHaveBeenCalledWith("lyra-dashboard", expect.any(Function));
		expect(render()).toEqual([
			expect.stringContaining("Lyra · idle"),
			expect.stringContaining("Live session · 0 workers · 0 tools"),
		]);
		await invoke("status");
		expect(ui.notify).toHaveBeenCalledWith(expect.stringMatching(/Lyra · idle.*\nLive session/), "info");
		const clock = vi.spyOn(Date, "now").mockReturnValue(10);
		await emit("agent_start");
		const read = { toolCallId: "private-id", toolName: "read", args: { path: "private" } };
		await emit("tool_execution_start", read);
		await emit("tool_execution_start", read);
		await emit("tool_execution_start", { toolCallId: "b", toolName: "private tool" });
		expect(dashboard.snapshot().main).toMatchObject({ state: "running", tool: "other", tools: 2 });
		expect(render()[0]).toContain(" · 2 tools · ");
		expect(render().join("\n")).not.toContain("private");
		await emit("tool_execution_end", { toolCallId: "b", result: "private" });
		clock.mockReturnValue(30);
		expect(dashboard.snapshot().main).toMatchObject({ tool: "read", elapsedMs: 20 });
		await emit("agent_end");
		clock.mockReturnValue(50);
		expect(dashboard.snapshot().main).toMatchObject({ state: "idle", tool: "", elapsedMs: 20, tools: 2 });
		await emit("agent_start");
		expect(dashboard.snapshot().main).toMatchObject({ elapsedMs: 0, tools: 2 });
		await shutdown();
		expect(ui.setWidget).toHaveBeenLastCalledWith("lyra-dashboard", undefined);
		expect(dashboard.snapshot()).toEqual(idle);
		clock.mockRestore();
	});

	it("fits the Pinwheel beside the summaries only when icons and available columns allow it", async () => {
		const { invoke, ui, render } = setup();
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		vi.stubEnv("TERM", "xterm-256color");
		vi.stubEnv("LYRA_ICONS", "unicode");
		const main = "Lyra · idle · 0ms · 0 tools · 0 tokens · $0.0000";
		const session = "Live session · 0 workers · 0 tools · 0 tokens · $0.0000";
		const mode = getTerminalColorMode();
		await invoke("show");
		const wide = [
			`${styleText("⡀⢞⡩⣅", { fg: parseColor("#a3ffdf") }, mode)} ${main}`,
			`${styleText("⠙⠶⠃⠜", { fg: parseColor("#009ab8") }, mode)} ${session}`,
		];
		expect(render().map((line) => line.trim())).toEqual(wide);
		await invoke("status");
		expect(ui.notify).toHaveBeenLastCalledWith(`Dashboard shown, web off\n${main}\n${session}`, "info");
		const fit = visibleWidth(wide[1]) + 2;
		expect(render(fit - 1).map((line) => line.trim())).toEqual([main, session]);
		expect(render(30).every((line) => visibleWidth(line) <= 30)).toBe(true);
		expect(render(fit).map((line) => line.trim())).toEqual(wide);
		vi.stubEnv("LYRA_ICONS", "off");
		expect(render().map((line) => line.trim())).toEqual([main, session]);
		vi.stubEnv("LYRA_ICONS", "nerd");
		vi.stubEnv("TERM", "dumb");
		expect(render().map((line) => line.trim())).toEqual([main, session]);
		expect(ui.setWidget).toHaveBeenCalledTimes(1);
	});

	it("ignores history on resume and counts only live assistant usage once across tool results", async () => {
		const { dashboard, emit, getEntries, start } = setup();
		const result = { role: "toolResult", usage: assistant.usage };
		getEntries.mockReturnValue([
			{ type: "message", message: assistant },
			{ type: "message", message: result },
		]);
		const idle = dashboard.snapshot();
		start("previous");
		await emit("message_end", { message: assistant });
		await emit("session_start", { reason: "resume" });
		expect(dashboard.snapshot()).toEqual(idle);
		await emit("agent_start");
		const message = { ...assistant, usage: { ...assistant.usage, totalTokens: 0 } };
		await emit("message_end", { message });
		await emit("message_end", { message });
		await emit("message_end", { message: result });
		await emit("agent_end", { messages: [message, result] });
		start("a");
		expect(dashboard.snapshot().session).toEqual({ tools: 0, workers: 1, tokens: 40, cost: 0.125 });
		await emit("session_start", { reason: "fork" });
		expect(dashboard.snapshot().session).toEqual({ tools: 0, workers: 0, tokens: 0, cost: 0 });
		expect(getEntries).not.toHaveBeenCalled();
	});
	it("correlates parallel runs, restores overlapping tools and freezes final metrics", async () => {
		const { dashboard, start, done, emit } = setup();
		await emit("agent_start");
		await emit("message_end", { message: assistant });
		await emit("tool_execution_start", { toolCallId: "a", toolName: "invoke_harness" });
		const clock = vi.spyOn(Date, "now").mockReturnValue(100);
		start("a");
		start("b");
		dashboard.event({
			kind: "turn_end",
			harnessId: "coding",
			turn: 1,
			activityRunId: "b",
			metrics: { totalTokens: 42, cost: 0.003 },
		});
		expect(dashboard.snapshot().workers[1]).toMatchObject({ state: "running", tokens: 42, cost: 0.003 });
		expect(dashboard.snapshot().session).toEqual({ tokens: 112, cost: 0.128, tools: 1, workers: 2 });
		const call = { harnessId: "coding", id: "b:1", tool: "read" };
		dashboard.activity({ ...call, kind: "start", args: {} });
		dashboard.activity({ ...call, kind: "start", args: {} });
		dashboard.activity({ ...call, kind: "start", id: "b:2", tool: "bash", args: {} });
		dashboard.activity({ ...call, kind: "end", id: "b:2", tool: "bash", result: null, isError: false });
		clock.mockReturnValue(120);
		expect(dashboard.snapshot().workers).toMatchObject([{ tools: 0 }, { tools: 2, tool: "read", elapsedMs: 20 }]);
		done("b");
		clock.mockReturnValue(200);
		dashboard.activity({ ...call, kind: "start", args: {} });
		expect(dashboard.snapshot().workers[0]).toEqual({
			agent: "coding",
			state: "completed",
			tools: 2,
			tool: "",
			elapsedMs: 20,
			tokens: 17,
			cost: 0.02,
		});
		for (let i = 0; i < 32; i++) start(String(i));
		expect(dashboard.snapshot().session).toEqual({ tokens: 87, cost: 0.145, tools: 3, workers: 34 });
		clock.mockRestore();
	});

	it("tracks hidden running workers and aggregates retired completions beyond 32 rows", () => {
		const { dashboard, start, done } = setup();
		for (let i = 0; i < 40; i++) start(String(i));
		dashboard.activity({ kind: "start", id: "0:x", harnessId: "coding", tool: "read", args: {} });
		dashboard.event({
			kind: "turn_end",
			harnessId: "coding",
			turn: 1,
			activityRunId: "0",
			metrics: { totalTokens: 42, cost: 0.125 },
		});
		expect(dashboard.snapshot().session).toEqual({ workers: 40, tools: 1, tokens: 42, cost: 0.125 });
		for (let i = 0; i < 40; i++) {
			done(String(i));
			expect(dashboard.snapshot().workers).toHaveLength(32);
		}
		const { workers, session } = dashboard.snapshot();
		expect(workers.every((worker) => worker.state === "completed" && worker.tools === 0)).toBe(true);
		expect(session).toEqual({ workers: 40, tools: 1, tokens: 680, cost: expect.closeTo(0.8) });
	});

	it("ticks once per second only while shown with running work", async () => {
		vi.useFakeTimers();
		try {
			const { emit, invoke, ui, start, done, shutdown, render } = setup();
			await emit("agent_start");
			expect(vi.getTimerCount()).toBe(0);
			await invoke("show");
			start("a");
			expect(vi.getTimerCount()).toBe(1);
			ui.setWidget.mockClear();
			vi.advanceTimersByTime(999);
			expect(ui.setWidget).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(render()[0]).toContain("1000ms");
			await emit("agent_end");
			vi.advanceTimersByTime(1000);
			expect(render()[2]).toContain("2000ms");
			done("a");
			expect(vi.getTimerCount()).toBe(0);
			start("b");
			await invoke("hide");
			expect(vi.getTimerCount()).toBe(0);
			await invoke("show");
			expect(vi.getTimerCount()).toBe(1);
			await emit("session_start", { reason: "resume" });
			expect(vi.getTimerCount()).toBe(0);
			await emit("agent_start");
			expect(vi.getTimerCount()).toBe(1);
			await shutdown();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("bounds history and exposes only allowlisted labels in snapshots and widget updates", async () => {
		const { dashboard, start, invoke, ui, shutdown, render } = setup();
		for (let i = 0; i < 100; i++) start(String(i));
		await invoke("show");
		start("private", "private agent");
		dashboard.activity({
			kind: "start",
			id: "private:call",
			harnessId: "private agent",
			tool: "private tool",
			args: "private",
		});
		expect(dashboard.snapshot().workers).toHaveLength(32);
		expect(dashboard.snapshot().workers.at(-1)).toMatchObject({ agent: "custom", tool: "other" });
		expect(ui.setWidget).toHaveBeenCalledTimes(3);
		const lines = render();
		expect(lines).toHaveLength(5);
		expect(lines[0]).toContain("Lyra · idle");
		expect(lines[1]).toContain("101 workers");
		await invoke("status");
		expect(JSON.stringify([dashboard.snapshot(), lines, ui.notify.mock.calls])).not.toContain("private");
		await invoke("hide");
		start("next");
		expect(ui.setWidget).toHaveBeenLastCalledWith("lyra-dashboard", undefined);
		await shutdown();
		expect(dashboard.snapshot().workers).toEqual([]);
	});

	it("requires TUI confirmation and stops the server explicitly or on shutdown", async () => {
		const { invoke, ui, shutdown } = setup();
		server.start.mockResolvedValue("http://localhost:1234");
		await invoke("web", "rpc");
		await invoke("web", "tui", false);
		expect(ui.confirm).not.toHaveBeenCalled();
		ui.confirm.mockResolvedValueOnce(false).mockResolvedValue(true);
		await invoke("web");
		expect(server.start).not.toHaveBeenCalled();
		await invoke("web");
		expect(ui.notify).toHaveBeenCalledWith("http://localhost:1234", "info");
		await invoke("stop");
		expect(server.stop).toHaveBeenCalledTimes(1);
		await invoke("web");
		await shutdown();
		expect(server.stop).toHaveBeenCalledTimes(2);
	});
});
