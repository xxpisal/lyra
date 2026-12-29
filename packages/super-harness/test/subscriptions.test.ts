// Exercise subscription callbacks with local events and a virtual clock only.
import {
	createEventBus,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSubscriptions } from "../src/subscriptions.ts";

function setup() {
	vi.useFakeTimers();
	const events = createEventBus();
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const notify = vi.fn();
	const ctx = { hasUI: true, ui: { notify } } as unknown as ExtensionCommandContext;
	const canRun = vi.fn(() => true);
	const handlers = new Map<string, (event?: ToolResultEvent, context?: ExtensionCommandContext) => void>();
	const on = (name: string, handler: (event?: ToolResultEvent, context?: ExtensionCommandContext) => void) =>
		handlers.set(name, handler);
	registerSubscriptions({ events, registerCommand, on } as unknown as ExtensionAPI, canRun);
	const [name, command] = registerCommand.mock.calls[0];
	expect(name).toBe("subscribe");
	const run = (args: string) => command.handler(args, ctx);
	const ci = (id: string) => events.emit("lyra:ci", { status: "failed", id, log: "private" });
	const result = (command: string, isError = true, toolCallId = "call") =>
		handlers.get("tool_result")!(
			{
				type: "tool_result",
				toolName: "bash",
				input: { command },
				isError,
				toolCallId,
				content: [{ type: "text", text: "private" }],
				details: undefined,
			},
			ctx,
		);
	return { run, ci, result, handlers, events, notify, canRun };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("session subscriptions", () => {
	it("requires opt-in, filters unrelated results and keeps payloads out of notifications", async () => {
		const { run, ci, result, notify, events } = setup();
		ci("private");
		result("npm test");
		expect(notify).not.toHaveBeenCalled();
		await run("checks");
		await run("checks");
		notify.mockClear();
		for (const data of [null, {}, { status: "failed" }, { status: "passed", id: "a" }]) events.emit("lyra:ci", data);
		result("echo npm test");
		result("npm test", false);
		expect(notify).not.toHaveBeenCalled();
		result("npm test -- private");
		ci("private");
		vi.advanceTimersByTime(31_000);
		ci("private");
		result("npm test -- private");
		expect(notify).toHaveBeenCalledTimes(2);
		await run("status");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Failures: 2. Latest: CI"), "info");
		for (const [text] of notify.mock.calls) expect(text).not.toContain("private");
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["node ../../node_modules/vitest/dist/cli.js --run test/example.test.ts", "cargo test", "python -m pytest"])(
		"recognizes failed project test: %s",
		async (command) => {
			const { run, result, notify } = setup();
			await run("checks");
			result(command);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Test failure"), "warning");
		},
	);

	it("coalesces bursts but accepts old IDs after bounded eviction", async () => {
		const { run, ci, notify } = setup();
		await run("checks");
		notify.mockClear();
		for (let i = 0; i < 65; i++) ci(String(i));
		expect(notify).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(30_000);
		ci("64");
		ci("0");
		expect(notify).toHaveBeenCalledTimes(2);
		await run("");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Failures: 66"), "info");
	});

	it("supports manual CI reporting and guided review without invoking tools or a model", async () => {
		const { run, canRun, notify } = setup();
		await run("report");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Enable"), "warning");
		await run("checks");
		await run("report");
		canRun.mockReturnValueOnce(false);
		await run("review");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("unavailable"), "warning");
		await run("review");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Open the failed job"), "info");
	});

	it("replaces the one-shot reminder and rejects invalid durations", async () => {
		const { run, notify } = setup();
		await run("remind 2m");
		await run("remind 1m");
		await run("remind 1441m");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Usage"), "warning");
		expect(vi.getTimerCount()).toBe(1);
		notify.mockClear();
		vi.advanceTimersByTime(180_000);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["cancel", "session_start", "session_shutdown"])("clears all subscriptions on %s", async (action) => {
		const { run, handlers, notify, ci, result } = setup();
		await run("checks");
		await run("remind 1m");
		ci("first");
		if (action === "cancel") await run(action);
		else handlers.get(action)!();
		notify.mockClear();
		ci("second");
		result("cargo test");
		vi.advanceTimersByTime(60_000);
		expect(notify).not.toHaveBeenCalled();
		await run("status");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("checks: off. Failures: 0"), "info");
	});
});
