// Exercise the same workspace switch used by invoke_harness, with no live models or browser.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerExperiments } from "../src/experiments.ts";
import { registerWorkspaces } from "../src/workspaces.ts";

const alternatives = "Speed up search | All parser tests pass | index keys | cache matches";
const scenario = "http://localhost:3000/login | heading Login | submit button";
const navigate = "mcp__playwright__browser_navigate";
const snapshot = "mcp__playwright__browser_snapshot";

function session(tools = ["invoke_harness", navigate, snapshot]) {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const handlers = new Map<string, ((event: object, ctx: ExtensionCommandContext) => unknown)[]>();
	const sendUserMessage = vi.fn<(prompt: string) => void>();
	const confirm = vi.fn(async () => true);
	const notify = vi.fn();
	const pi = {
		registerCommand,
		sendUserMessage,
		getActiveTools: () => tools,
		on(name: string, fn: (event: object, ctx: ExtensionCommandContext) => unknown) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd: "/repo",
		hasUI: true,
		ui: { confirm, notify },
		abort: vi.fn(),
		isProjectTrusted: () => true,
		isIdle: () => true,
		hasPendingMessages: () => false,
	} as unknown as ExtensionCommandContext;
	const workspaces = registerWorkspaces(pi);
	registerExperiments(pi);
	const run = (name: string, args: string) =>
		registerCommand.mock.calls.find(([id]) => id === name)![1].handler(args, ctx);
	function emit(name: string, event = {}) {
		return handlers
			.get(name)
			?.map((fn) => fn(event, ctx))
			.at(-1);
	}
	function start() {
		const prompt = sendUserMessage.mock.calls[0][0];
		emit("before_agent_start", { messageType: "user", prompt });
		return prompt;
	}
	function call(toolName: string, input: object) {
		return emit("tool_call", { toolName, input, toolCallId: toolName });
	}
	return { ctx, run, emit, call, start, sendUserMessage, confirm, notify, workspaces };
}

describe("experiment approval", () => {
	it("requires active tools, trust, idle UI and consent, rechecking after approval", async () => {
		const { ctx, run, confirm, sendUserMessage, workspaces } = session();
		ctx.isProjectTrusted = () => false;
		await run("alternatives", alternatives);
		ctx.isProjectTrusted = () => true;
		ctx.isIdle = () => false;
		await run("browser-test", scenario);
		ctx.isIdle = () => true;
		expect(confirm).not.toHaveBeenCalled();
		confirm.mockResolvedValueOnce(false);
		await run("alternatives", alternatives);
		confirm.mockImplementationOnce(async () => {
			ctx.hasPendingMessages = () => true;
			return true;
		});
		await run("browser-test", scenario);
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(workspaces()).toBe(false);
	});
	it("rejects missing or mismatched tools and malformed requests before consent", async () => {
		const { run, confirm, notify } = session([navigate, "browser_snapshot"]);
		await run("browser-test", scenario);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("not requested"), "warning");
		await run("alternatives", alternatives);
		expect(confirm).not.toHaveBeenCalled();
		const normal = session();
		for (const target of [
			"https://example.org",
			"file:///etc",
			"http://localhost@evil",
			"http://localhost/?key=x",
			"http://localhost:99999",
		])
			await normal.run("browser-test", `${target} | visible`);
		for (const args of ["x | y | a | A", "x | | a | b", "x | y | a | b\nnext"])
			await normal.run("alternatives", args);
		expect(normal.confirm).not.toHaveBeenCalled();
	});
});

describe("/browser-test", () => {
	it("permits one exact navigation then a snapshot only after success", async () => {
		const { run, start, call, emit, notify } = session();
		await run("browser-test", scenario);
		expect(start()).toContain('["heading Login","submit button"]');
		expect(call(snapshot, {})).toMatchObject({ block: true });
		expect(call(navigate, { url: "http://localhost:3000/logout" })).toMatchObject({ block: true });
		expect(call(navigate, { url: "http://localhost:3000/login" })).toBeUndefined();
		expect(call(snapshot, {})).toMatchObject({ block: true });
		emit("tool_result", { toolCallId: navigate, isError: false });
		expect(call(snapshot, { filename: "out" })).toMatchObject({ block: true });
		expect(call(snapshot, {})).toBeUndefined();
		emit("tool_result", { toolCallId: snapshot, isError: true });
		emit("agent_settled");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("incomplete"), "warning");
		expect(call("read", {})).toBeUndefined();
	});
});

describe("/alternatives", () => {
	it("pins isolation for one exact parallel request even if switched off; never permits parent edits", async () => {
		const { run, start, call, emit, workspaces, confirm } = session();
		await run("alternatives", alternatives);
		const prompt = start();
		expect(confirm).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(prompt), expect.any(Object));
		const [request] = JSON.parse(prompt.split("\n")[1]);
		expect(request.name).toBe("invoke_harness");
		expect(request.input.concurrency).toBe(2);
		expect(request.input.tasks).toHaveLength(2);
		for (const task of request.input.tasks) {
			expect(task.harnessId).toBe("coding");
			expect(task.task).toContain("Acceptance: All parser tests pass");
			expect(task.cwd).toBeUndefined();
		}
		expect(request.input.tasks[0].task).toContain("Approach: index keys");
		expect(request.input.tasks[1].task).toContain("Approach: cache matches");
		await run("workspaces", "off");
		expect(workspaces()).toBe(true);
		expect(call(request.name, { ...request.input, cwd: "/repo" })).toMatchObject({ block: true });
		expect(call(request.name, request.input)).toBeUndefined();
		emit("tool_result", { toolCallId: request.name, isError: false });
		expect(call(request.name, request.input)).toMatchObject({ block: true });
		expect(call("bash", { command: "git merge" })).toMatchObject({ block: true });
		emit("agent_settled");
		expect(workspaces()).toBe(false);
	});
	it("releases isolation after dispatch errors or session reset, preserving user opt-in", async () => {
		const { run, emit, workspaces, sendUserMessage } = session();
		sendUserMessage.mockImplementationOnce(() => {
			throw new Error("unavailable");
		});
		await run("alternatives", alternatives);
		expect(workspaces()).toBe(false);
		await run("workspaces", "on");
		await run("alternatives", alternatives);
		emit("agent_settled", { aborted: true });
		expect(workspaces()).toBe(true);
		emit("session_start");
		expect(workspaces()).toBe(false);
	});
});
