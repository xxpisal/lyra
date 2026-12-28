import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	DefaultResourceLoader,
	type ExtensionCommandContext,
	type ExtensionToolContext,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import * as agy from "../src/agy.ts";
import { createSuperHarnessExtension } from "../src/extension.ts";

const success = { kind: "completed", output: "done", turns: 1 } as const;

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function setup() {
	const cwd = mkdtempSync(join(tmpdir(), "lyra-agy-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	vi.stubEnv("LYRA_LEDGER_PATH", join(cwd, "ledger"));
	vi.stubEnv("LYRA_MAX_COST_USD", undefined);
	vi.stubEnv("LYRA_MAX_TOKENS", undefined);
	vi.spyOn(agy, "findAgy").mockReturnValue("/mock/agy");
	const launch = vi.spyOn(agy, "runAgy").mockResolvedValue(success);
	const manager = SessionManager.create(cwd, cwd);
	const message = () => manager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noPromptTemplates: true,
		noThemes: true,
		noSkills: true,
		extensionFactories: [createSuperHarnessExtension({ cwd, agentDir: cwd })],
	});
	await loader.reload();
	const {
		extensions: [extension],
		runtime,
		errors,
	} = loader.getExtensions();
	expect(errors).toEqual([]);
	runtime.getThinkingLevel = () => "off";
	runtime.getActiveTools = () => ["invoke_harness"];
	runtime.appendEntry = (type, data) => manager.appendCustomEntry(type, data);
	const dispatch = vi.fn();
	runtime.sendUserMessage = dispatch;
	const notify = vi.fn();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);
	const ctx = {
		cwd,
		mode: "tui",
		hasUI: true,
		sessionManager: manager,
		isIdle: () => true,
		ui: { notify, confirm, setStatus: vi.fn() },
	} as unknown as ExtensionCommandContext & ExtensionToolContext;
	const run = (args: string, name = "agy") => extension.commands.get(name)!.handler(args, ctx);
	async function emit(type: string, fields = {}) {
		for (const handler of extension.handlers.get(type) ?? []) {
			const result = await handler({ type, ...fields }, ctx);
			if (result) return result;
		}
	}
	const invoke = extension.tools.get("invoke_harness")!.definition;
	const journal = () =>
		manager
			.getEntries()
			.flatMap((e) => (e.type === "custom" && e.customType === "super-harness:recovery:v1" ? [e.data] : []));
	return { run, emit, invoke, launch, message, manager, journal, ctx, confirm, notify, dispatch };
}

it("refuses buffered and memory-only journals and persists the start before launching", async () => {
	const { run, manager, message, launch, confirm, notify, ctx } = await setup();
	manager.appendCustomEntry("setup", {});
	const path = manager.getSessionFile()!;
	await run("Update tests");
	expect(existsSync(path)).toBe(false);
	expect(notify).toHaveBeenCalledWith(expect.stringContaining("normal message in a saved session"), "warning");
	ctx.sessionManager = SessionManager.inMemory(ctx.cwd);
	await run("Update tests");
	expect(confirm).not.toHaveBeenCalled();
	expect(launch).not.toHaveBeenCalled();
	ctx.sessionManager = manager;
	message();
	let atLaunch = "";
	launch.mockImplementationOnce(async () => {
		atLaunch = readFileSync(path, "utf8");
		return success;
	});
	await run("Update tests");
	await setImmediate();
	expect(atLaunch).toContain('"state":"started"');
	expect(readFileSync(path, "utf8")).toContain('"state":"completed"');
});

it("awaits consent but releases input for cancel, retaining ownership until close across unrelated turns", async () => {
	const { run, emit, message, launch, confirm, notify, journal } = await setup();
	message();
	const consent = Promise.withResolvers<boolean>();
	confirm.mockReturnValueOnce(consent.promise);
	const child = Promise.withResolvers<agy.AgyReply>();
	launch.mockReturnValueOnce(child.promise);
	const returned = vi.fn();
	const command = run("Update tests").then(returned);
	await setImmediate();
	expect(returned).not.toHaveBeenCalled();
	expect(launch).not.toHaveBeenCalled();
	consent.resolve(true);
	await setImmediate();
	expect(returned).toHaveBeenCalledOnce();
	await command;
	await emit("agent_end");
	await run("review", "recovery");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("1 running"), "info");
	await run("cancel");
	expect(launch.mock.calls[0][3].aborted).toBe(true);
	await run("Second launch");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("busy"), "warning");
	child.resolve(success);
	await setImmediate();
	expect(journal()).toMatchObject([{ state: "started" }]);
	await run("review", "recovery");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("1 unresolved"), "warning");
});

it("cancels and drains direct work on shutdown without stale completion writes", async () => {
	const { run, emit, message, launch, journal } = await setup();
	message();
	const child = Promise.withResolvers<agy.AgyReply>();
	launch.mockReturnValueOnce(child.promise);
	await run("Update tests");
	const drained = vi.fn();
	const shutdown = emit("session_shutdown", { reason: "quit" }).then(drained);
	await setImmediate();
	expect(launch.mock.calls[0][3].aborted).toBe(true);
	expect(drained).not.toHaveBeenCalled();
	child.resolve(success);
	await shutdown;
	expect(journal()).toMatchObject([{ state: "started" }]);
});

it("holds interactive factory exclusion from dispatch through continuations until final settlement", async () => {
	const { run, emit, message, dispatch, launch, confirm } = await setup();
	message();
	await run("Build it", "factory");
	await run("Update tests");
	await emit("agent_start");
	await emit("agent_end");
	await run("Update tests");
	await run("Overlap", "factory");
	expect(dispatch).toHaveBeenCalledOnce();
	expect(confirm).not.toHaveBeenCalled();
	expect(launch).not.toHaveBeenCalled();
	await emit("agent_settled");
	await run("Update tests");
	await setImmediate();
	expect(launch).toHaveBeenCalledOnce();
});

it.each(["cancel", "failure", "denied", "success"])(
	"journals routed %s independently of parent success",
	async (outcome) => {
		const { run, emit, message, invoke, launch, ctx, journal, confirm } = await setup();
		message();
		await run("on");
		const input = { harnessId: "agy", task: "Update tests" };
		const event = { toolCallId: "route", toolName: "invoke_harness", input, args: input };
		await emit("tool_execution_start", event);
		expect(await emit("tool_call", event)).toBeUndefined();
		if (outcome === "denied") confirm.mockResolvedValueOnce(false);
		if (outcome === "failure") launch.mockResolvedValueOnce({ kind: "failed", error: "Invalid response" });
		if (outcome === "cancel")
			launch.mockImplementationOnce(async () => {
				await run("cancel");
				return success;
			});
		const parent = new AbortController();
		const result = await invoke.execute("route", input, parent.signal, undefined, ctx);
		expect(parent.signal.aborted).toBe(false);
		await emit("tool_execution_end", { ...event, result, isError: false, durationMs: 1 });
		await emit("agent_end");
		const uncertain = outcome === "cancel" || outcome === "failure";
		expect(launch).toHaveBeenCalledTimes(outcome === "denied" ? 0 : 1);
		expect(journal()).toMatchObject(
			uncertain ? [{ state: "started" }] : [{ state: "started" }, { state: "completed" }],
		);
		if (uncertain)
			expect(await emit("tool_call", { toolName: "write", toolCallId: "next", input: {} })).toMatchObject({
				block: true,
			});
	},
);

it.each(["write", "read"])("does not lose a writer when a duplicate %s ends early", async (toolName) => {
	const { run, emit, message, confirm, launch } = await setup();
	message();
	const writer = { toolCallId: "same", toolName: "write" };
	await emit("tool_execution_start", writer);
	await emit("tool_execution_start", { ...writer, toolName });
	await emit("tool_execution_end", { ...writer, toolName, isError: true });
	await run("Update tests");
	expect(confirm).not.toHaveBeenCalled();
	await emit("tool_execution_end", { ...writer, isError: false, durationMs: 1 });
	await emit("agent_end");
	await run("Update tests");
	await setImmediate();
	expect(launch).toHaveBeenCalledOnce();
});
