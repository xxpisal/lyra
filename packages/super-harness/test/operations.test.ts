// Local command integration with real Git status, guarded restores and the session event bus.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, type ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../coding-agent/src/core/extensions/loader.ts";
import { ChangeReview } from "../src/change-review.ts";
import { createSuperHarnessExtension } from "../src/extension.ts";
import { registerOperations } from "../src/operations.ts";
import { registerSubscriptions } from "../src/subscriptions.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "operations-")));
	dirs.push(cwd);
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
	const put = (path: string, content: string) => writeFileSync(join(cwd, path), content);
	const read = (path: string) => readFileSync(join(cwd, path), "utf8");
	const index = () => readFileSync(join(cwd, ".git/index"));
	const events = createEventBus();
	const notify = vi.fn();
	const select = vi.fn<ExtensionCommandContext["ui"]["select"]>();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);
	const ctx = {
		cwd,
		hasUI: true,
		isIdle: () => true,
		ui: { notify, select, confirm },
	} as unknown as ExtensionCommandContext;
	const onDiscard = vi.fn();
	const canRun = vi.fn(() => true);
	let review!: ChangeReview;
	const extension = await loadExtensionFromFactory(
		(pi) => {
			review = new ChangeReview(pi, onDiscard);
			const subscriptions = registerSubscriptions(pi, canRun);
			registerOperations(pi, { review, subscriptions });
		},
		cwd,
		events,
		createExtensionRuntime(),
	);
	const { commands, handlers } = extension;
	expect([...commands.keys()]).toEqual(["changes", "subscribe", "timeline", "watch", "pr"]);
	expect(handlers.has("tool_execution_start")).toBe(false);
	expect(handlers.has("tool_execution_end")).toBe(false);
	const run = (name: string, args = "") => commands.get(name)!.handler(args, ctx);
	const emit = async (type: string, data = {}) => {
		for (const handler of handlers.get(type) ?? []) await handler({ type, ...data }, ctx);
	};
	const write = (path: string, content: string) => {
		const call = { tool: "write", id: path, harnessId: "local-worker" };
		review.track({ ...call, kind: "start", args: { path, content } });
		put(path, content);
		review.track({ ...call, kind: "end", isError: false, result: null });
	};
	const discard = async (path: string, position = 0) => {
		select
			.mockImplementationOnce(async (_, options) => options[position])
			.mockResolvedValueOnce(path)
			.mockResolvedValueOnce("Discard");
		await run("timeline");
	};
	const result = (command: string, isError = true) =>
		emit("tool_result", {
			toolName: "bash",
			toolCallId: "call",
			input: { command },
			isError,
			content: [{ text: "private" }],
		});
	const ci = () => events.emit("lyra:ci", { status: "failed", id: "private", log: "private" });
	return {
		review,
		cwd,
		canRun,
		git,
		put,
		read,
		index,
		notify,
		select,
		confirm,
		onDiscard,
		run,
		emit,
		write,
		discard,
		result,
		ci,
	};
}

describe("timeline", () => {
	it("uses the host's edit events and invalidates the timeline on a session tree switch", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "timeline-")));
		dirs.push(cwd);
		execFileSync("git", ["init", "-q"], { cwd });
		const runtime = createExtensionRuntime();
		const { commands, handlers } = await loadExtensionFromFactory(
			createSuperHarnessExtension({ cwd, agentDir: cwd }),
			cwd,
			createEventBus(),
			runtime,
		);
		runtime.getThinkingLevel = () => "off";
		const notify = vi.fn();
		const select = vi
			.fn<ExtensionCommandContext["ui"]["select"]>()
			.mockImplementationOnce(async (_, options) => options[0]);
		const ctx = {
			cwd,
			mode: "tui",
			sessionManager: SessionManager.inMemory(cwd),
			hasUI: true,
			isIdle: () => true,
			ui: { notify, select, setStatus: vi.fn() },
		} as unknown as ExtensionCommandContext;
		const emit = async (type: string, data = {}) => {
			for (const handler of handlers.get(type) ?? []) await handler({ type, ...data }, ctx);
		};
		onTestFinished(() => emit("session_shutdown", { reason: "quit" }));
		const call = { toolName: "edit", toolCallId: "edit-1" };
		const path = join(cwd, "file.ts");
		writeFileSync(path, "before");
		await emit("tool_execution_start", {
			...call,
			args: { path: "file.ts", edits: [{ oldText: "before", newText: "after" }] },
		});
		writeFileSync(path, "after");
		await emit("tool_execution_end", { ...call, isError: false, result: { content: [] } });
		await emit("agent_end", { messages: [] });
		const timeline = commands.get("timeline")!.handler;
		await timeline("", ctx);
		expect(select.mock.lastCall?.[1]).toEqual(["file.ts", "Accept all"]);
		await emit("session_tree");
		await timeline("", ctx);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("No agent edits"), "info");
	});
	it("shares verified worker edits and acceptance with /changes", async () => {
		const { git, review, cwd, write, run, select, notify } = await setup();
		git("init", "-q");
		review.begin(cwd);
		write("a", "created");
		review.end();
		select.mockImplementationOnce(async (_, options) => options[0]).mockResolvedValueOnce("Accept all");
		await run("timeline");
		expect(select.mock.lastCall?.[1]).toEqual(["a", "Accept all"]);
		await run("changes");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("No verified changes"), "info");
		await run("timeline");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("No agent edits"), "info");
	});
	it("invalidates a historical discard when the session resets during confirmation", async () => {
		const { git, review, cwd, put, write, read, discard, confirm, onDiscard } = await setup();
		git("init", "-q");
		put("a", "original");
		review.begin(cwd);
		write("a", "changed");
		review.end();
		review.begin(cwd);
		write("b", "second");
		review.end();
		confirm.mockImplementationOnce(async () => {
			review.clear();
			return true;
		});
		await discard("a", 1);
		expect(confirm).toHaveBeenCalledOnce();
		expect(onDiscard).not.toHaveBeenCalled();
		expect(read("a")).toBe("changed");
	});
	it("previews a previous run and restores one dirty file only after confirmation", async () => {
		const { git, put, read, index, select, confirm, onDiscard, review, cwd, write, discard } = await setup();
		git("init", "-q");
		put("a", "staged");
		git("add", "a");
		const before = index();
		put("a", "user");
		review.begin(cwd);
		write("a", "agent");
		review.end();
		review.begin(cwd);
		write("b", "other");
		review.end();
		confirm.mockResolvedValueOnce(false);
		await discard("a", 1);
		expect(select.mock.calls[2][0]).toContain("+agent");
		expect(read("a")).toBe("agent");
		expect(onDiscard).not.toHaveBeenCalled();
		await discard("a", 1);
		expect(read("a")).toBe("user");
		expect(read("b")).toBe("other");
		expect(index()).toEqual(before);
		expect(onDiscard).toHaveBeenCalledOnce();
	});
	it("refuses stale edits, never deletes new files and forgets history on reset", async () => {
		const { git, put, read, notify, confirm, review, cwd, write, run, discard } = await setup();
		git("init", "-q");
		put("a", "user");
		review.begin(cwd);
		write("a", "agent");
		write("b", "added");
		review.end();
		put("a", "newer");
		await discard("b");
		await discard("a");
		expect(read("a")).toBe("newer");
		expect(read("b")).toBe("added");
		expect(confirm).not.toHaveBeenCalled();
		review.clear();
		await run("timeline");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("No agent edits"), "info");
	});
});

describe("watch", () => {
	it("shares failures, review availability and cancellation with /subscribe", async () => {
		const { run, ci, result, notify, canRun } = await setup();
		await run("subscribe", "checks");
		await run("watch", "ci");
		notify.mockClear();
		ci();
		expect(notify).toHaveBeenCalledOnce();
		canRun.mockReturnValueOnce(false);
		await run("watch", "review");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("unavailable"), "warning");
		await run("subscribe", "status");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Failures: 1. Latest: CI"), "info");
		await run("subscribe", "cancel");
		notify.mockClear();
		await result("node --test");
		ci();
		expect(notify).not.toHaveBeenCalled();
	});
	it("requires local opt-in, separately gates CI, deduplicates and detaches on stop and shutdown", async () => {
		const { run, emit, result, ci, notify } = await setup();
		await result("node --test");
		ci();
		expect(notify).not.toHaveBeenCalled();
		await run("watch", "checks");
		notify.mockClear();
		ci();
		await result("echo test");
		await result("node --test private");
		await result("node --test private");
		expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Test failure"), "warning");
		await run("watch", "ci");
		ci();
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("CI failure"), "warning");
		await run("watch", "review");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Manual review"), "info");
		expect(notify.mock.calls.flat().join(" ")).not.toMatch(/private|\/subscribe/);
		for (const end of ["stop", "session_shutdown"]) {
			await run("watch", "ci");
			if (end === "stop") await run("watch", end);
			else await emit(end);
			notify.mockClear();
			ci();
			await result("node --test");
			expect(notify).not.toHaveBeenCalled();
		}
	});
});

describe("pr", () => {
	it("reports real Git status and observed outcomes without exposing arguments or modifying the index", async () => {
		const { git, put, index, read, result, run, notify, emit } = await setup();
		git("init", "-q");
		put("a", "staged");
		git("add", "a");
		const before = index();
		put("a", "private");
		put(".env.private", "private");
		put("notes.md", "private");
		await result("node --test private", false);
		await result("cargo test private");
		await run("pr");
		const draft = notify.mock.calls[0][0];
		for (const text of ["`AM` `a`", "notes.md", "node --test: shell succeeded", "cargo test: shell failed", "Risks"])
			expect(draft).toContain(text);
		expect(draft).not.toContain("private");
		expect(index()).toEqual(before);
		expect(read("a")).toBe("private");
		await emit("session_start");
		await run("pr", "draft");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("No test results observed"), "info");
	});
	it("does not run configured working-tree filters", async () => {
		const { git, put, run, read, notify } = await setup();
		git("init", "-q");
		put("a", "original");
		git("add", "a");
		put(".gitattributes", "a filter=fixture\n");
		git("config", "filter.fixture.clean", "echo ran > marker; cat");
		put("a", "modified");
		await run("pr");
		expect(() => read("marker")).toThrow(/ENOENT/);
		expect(notify).toHaveBeenCalledOnce();
	});
	it("does not invent a draft for missing or clean repositories", async () => {
		const { git, run, notify } = await setup();
		await run("pr");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("unavailable"), "warning");
		git("init", "-q");
		await run("pr");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("No staged"), "info");
	});
});
