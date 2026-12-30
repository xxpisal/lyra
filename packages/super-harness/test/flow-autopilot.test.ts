// Offline command tests with an in-memory branch and controlled, non-model workers.
import { type ExtensionAPI, type ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { type RegisterFlowOptions, registerFlow } from "../src/flow/index.ts";
import type { RunTask } from "../src/flow/nightshift.ts";
import { liveBatches, load, save, type Task } from "../src/flow/state.ts";

function task(id: string, overrides: Partial<Task> = {}): Task {
	return {
		id,
		title: `Implement ${id}`,
		areas: [id],
		criteria: [`Check ${id}`],
		dependsOn: [],
		status: "todo",
		mode: "afk",
		evidence: [],
		...overrides,
	};
}
const passed = { ok: true, evidence: ["fresh checks passed"] };

function harness(options: RegisterFlowOptions = {}) {
	const sessionManager = SessionManager.inMemory("/tmp/lyra-mission");
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>();
	const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);
	const sendUserMessage = vi.fn();
	const pi = {
		registerCommand(name, def) {
			commands.set(name, def.handler);
		},
		appendEntry(type, data) {
			sessionManager.appendCustomEntry(type, data);
		},
		sendUserMessage,
	} satisfies Partial<ExtensionAPI> as unknown as ExtensionAPI;
	const ctx = {
		sessionManager,
		ui: { notify, confirm },
		isIdle: () => true,
		hasUI: true,
		hasPendingMessages: () => false,
	} as unknown as ExtensionCommandContext;
	const run = vi.fn<RunTask>(async () => passed);
	registerFlow(pi, { run, ...options });
	return {
		pi,
		ctx,
		confirm,
		notify,
		sendUserMessage,
		run,
		command: async (args: string, name = "autopilot") => commands.get(name)!(args, ctx),
		board: () => load(ctx),
		plan(tasks = [task("a"), task("b"), task("c")]) {
			save(pi, { ...load(ctx), approved: true, mode: "autonomous", tasks });
		},
		settle: () => vi.waitFor(() => expect(liveBatches.has(pi)).toBe(false), { interval: 1 }),
	};
}

describe("mission admission", () => {
	it("stages a guided goal without sending, overwriting or granting authority", async () => {
		const h = harness();
		await h.command("on build a widget");
		await h.command("on replace it");
		expect(h.board()).toMatchObject({ brief: "build a widget", mode: "guided", approved: false });
		await h.command("on");
		await h.command("run");
		expect(h.board().mode).toBe("autonomous");
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		await h.command("off");
		expect(h.board().mode).toBe("direct");
	});

	it("previews and confirms only the bounded independent set, never newly eligible or overlapping tasks", async () => {
		const h = harness();
		h.plan([
			task("a"),
			task("overlap", { areas: ["a/x"] }),
			task("dep", { dependsOn: ["a"] }),
			task("human", { mode: "human" }),
			task("b"),
			task("c"),
			task("extra"),
		]);
		await h.command("workers 2");
		await h.command("duration 2h");
		await h.command("preview 3");
		expect(h.confirm).not.toHaveBeenCalled();
		await h.command("run 3", "ghost");
		await h.settle();
		expect(h.confirm).toHaveBeenCalledTimes(1);
		const body = h.confirm.mock.calls[0][1];
		expect(body).toContain("2 waves, 120m");
		expect(body).toContain("Check c");
		expect(body).not.toMatch(/Implement (overlap|dep|human|extra)/);
		expect(h.run.mock.calls.map(([t]) => t.id)).toEqual(["a", "b", "c"]);
		expect(h.board().tasks.map((t) => t.status)).toEqual([
			"review",
			"todo",
			"todo",
			"todo",
			"review",
			"review",
			"todo",
		]);
	});

	it("rejects invalid limits, refusal, missing isolation, and unresolved recovery before dispatch", async () => {
		const h = harness();
		h.plan();
		for (const arg of ["workers 9", "workers 0", "duration 0", "duration 25h", "run 9", "run -1"])
			await h.command(arg);
		expect(h.confirm).not.toHaveBeenCalled();
		h.confirm.mockResolvedValueOnce(false);
		await h.command("run");
		h.pi.appendEntry("super-harness:recovery:v1", { id: "a".repeat(24), state: "started", tool: "bash" });
		await h.command("run");
		expect(h.confirm).toHaveBeenCalledTimes(1);
		expect(h.run).not.toHaveBeenCalled();
		const noIsolation = harness({ run: undefined });
		noIsolation.plan();
		await noIsolation.command("run");
		expect(noIsolation.confirm).not.toHaveBeenCalled();
	});

	it("rechecks branch and session policy after confirmation", async () => {
		let limit = 1;
		const h = harness({ maxConcurrency: () => limit });
		h.plan();
		h.confirm.mockImplementationOnce(async () => {
			h.plan();
			return true;
		});
		await h.command("run");
		h.confirm.mockImplementationOnce(async () => {
			limit = 0;
			return true;
		});
		await h.command("run");
		expect(h.confirm).toHaveBeenCalledTimes(2);
		expect(h.run).not.toHaveBeenCalled();
	});
});

describe("background mission lifetime", () => {
	it("pauses at a wave boundary, shares status and lock with Night Shift, and stops on failure", async () => {
		const h = harness();
		h.plan();
		const first = Promise.withResolvers<typeof passed>();
		h.run.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ ok: false, evidence: ["verification failed"] });
		await h.command("run");
		await h.command("pause", "ghost");
		await h.command("", "mission");
		expect(h.notify.mock.calls.at(-1)?.[0]).toMatch(/paused.*\na: running/);
		first.resolve(passed);
		await vi.waitFor(() => expect(h.board().tasks[0].status).toBe("review"), { interval: 1 });
		await h.command("run", "nightshift");
		expect(h.run).toHaveBeenCalledTimes(1);
		await h.command("resume");
		await h.settle();
		expect(h.board().tasks.map((t) => t.status)).toEqual(["review", "blocked", "todo"]);
	});

	it.each(["stop", "off", "timeout"])("aborts on %s but retains exclusion until workers settle", async (action) => {
		vi.useFakeTimers();
		try {
			const h = harness();
			h.plan();
			const first = Promise.withResolvers<typeof passed>();
			h.run.mockReturnValueOnce(first.promise);
			await h.command("duration 1m");
			await h.command("run");
			if (action !== "timeout") await h.command(action, "ghost");
			else await vi.advanceTimersByTimeAsync(60_000);
			expect(h.run.mock.calls[0][1].signal?.aborted).toBe(true);
			expect(liveBatches.has(h.pi)).toBe(true);
			first.resolve(passed);
			await vi.advanceTimersByTimeAsync(0);
			expect(liveBatches.has(h.pi)).toBe(false);
			expect(h.board().mode).toBe(action === "off" ? "direct" : "autonomous");
			expect(h.board().tasks.map((t) => t.status)).toEqual(["blocked", "todo", "todo"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("checks live admission again before each wave", async () => {
		let allowed = true;
		const h = harness({ canContinue: () => allowed });
		h.plan();
		h.run.mockImplementationOnce(async () => {
			allowed = false;
			return passed;
		});
		await h.command("start 3", "ghost");
		await h.settle();
		expect(h.run).toHaveBeenCalledTimes(1);
		expect(h.board().tasks.map((t) => t.status)).toEqual(["review", "todo", "todo"]);
	});

	it("never writes stale results or launches another wave after a branch change", async () => {
		const h = harness();
		h.plan();
		h.run.mockImplementationOnce(async () => {
			h.plan([task("elsewhere")]);
			return passed;
		});
		await h.command("run");
		await h.settle();
		expect(h.run).toHaveBeenCalledTimes(1);
		expect(h.board().tasks).toEqual([task("elsewhere")]);
	});
});
