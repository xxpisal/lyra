import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerBoard } from "../src/flow/board.ts";
import { type NightshiftOptions, type RunTask, registerNightshift } from "../src/flow/nightshift.ts";
import { type Flow, load, save, type Task } from "../src/flow/state.ts";

type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];

function createDeferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function createHarness(
	options: {
		hasUI?: boolean;
		idle?: boolean;
		pendingMessages?: boolean;
		signal?: AbortSignal;
		run?: RunTask;
		nightshiftOptions?: NightshiftOptions;
	} = {},
) {
	const sessionManager = SessionManager.inMemory("/tmp/lyra-nightshift-test");
	const commands = new Map<string, CommandHandler>();
	const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();
	const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);
	const runTask = vi.fn<RunTask>(options.run ?? (async () => ({ ok: true, evidence: ["tests passed"] })));

	const pi = {
		registerCommand(name: string, def: { handler: CommandHandler }) {
			commands.set(name, def.handler);
		},
		appendEntry(customType: string, data?: unknown) {
			sessionManager.appendCustomEntry(customType, data);
		},
		sendUserMessage,
	} as unknown as ExtensionAPI;

	registerNightshift(pi, runTask, options.nightshiftOptions);

	let idle = options.idle ?? true;
	let pendingMessages = options.pendingMessages ?? false;
	let signal = options.signal;
	const ctx = {
		cwd: "/tmp/lyra-nightshift-test",
		hasUI: options.hasUI ?? true,
		get signal() {
			return signal;
		},
		sessionManager,
		isIdle: () => idle,
		hasPendingMessages: () => pendingMessages,
		ui: { notify, confirm },
	} as unknown as ExtensionCommandContext;

	return {
		pi,
		ctx,
		sessionManager,
		commands,
		sendUserMessage,
		notify,
		confirm,
		runTask,
		setIdle(value: boolean) {
			idle = value;
		},
		setPendingMessages(value: boolean) {
			pendingMessages = value;
		},
		setSignal(value: AbortSignal | undefined) {
			signal = value;
		},
		run(args = "", overrideCtx?: ExtensionCommandContext) {
			const handler = commands.get("nightshift");
			if (!handler) throw new Error("Command /nightshift not registered");
			return handler(args, overrideCtx ?? ctx);
		},
		loadFlow() {
			return load(ctx as unknown as ExtensionContext);
		},
		saveFlow(flow: Flow) {
			save(pi, flow);
		},
		lastNotice(): [string, string | undefined] {
			const call = notify.mock.calls.at(-1);
			if (!call) throw new Error("No notify calls recorded");
			return [call[0], call[1]];
		},
	};
}

function makeTask(overrides: Partial<Task> = {}): Task {
	return {
		id: "t1",
		title: "Implement slice 1",
		criteria: ["Unit tests pass"],
		dependsOn: [],
		areas: ["src/a.ts"],
		mode: "afk",
		status: "todo",
		evidence: [],
		...overrides,
	};
}

function makeFlow(overrides: Partial<Flow> = {}): Flow {
	return {
		mode: "autonomous",
		brief: "Ship nightshift",
		prd: "Bounded opt-in autonomous batch runner.",
		tasks: [makeTask()],
		approved: true,
		archived: false,
		...overrides,
	};
}

describe("registerNightshift dry preview and arguments", () => {
	it("registers /nightshift and performs dry preview by default without mutating state or dispatching", async () => {
		const h = createHarness();
		expect([...h.commands.keys()]).toEqual(["nightshift"]);

		const initial = makeFlow({
			tasks: [
				makeTask({ id: "t1", title: "Slice A", areas: ["src/a.ts"] }),
				makeTask({ id: "t2", title: "Slice B", areas: ["src/b.ts"] }),
				makeTask({ id: "t3", title: "Conflict with A", areas: ["src/a.ts"] }),
			],
		});
		h.saveFlow(initial);

		await h.run("");
		const [text, level] = h.lastNotice();
		expect(level).toBe("info");
		expect(text).toContain("dry run; no tasks dispatched");
		expect(text).toContain("t1: Slice A");
		expect(text).not.toContain("t2: Slice B");
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.runTask).not.toHaveBeenCalled();
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.loadFlow()).toEqual(initial);

		await h.run("preview 3");
		const [multiText] = h.lastNotice();
		expect(multiText).toContain("t1: Slice A");
		expect(multiText).toContain("t2: Slice B");
		expect(multiText).not.toContain("t3: Conflict with A");
		expect(h.runTask).not.toHaveBeenCalled();
	});

	it("shows help and rejects invalid arguments or out-of-range concurrency without side effects", async () => {
		const h = createHarness();
		h.saveFlow(makeFlow());

		await h.run("help");
		expect(h.lastNotice()[1]).toBe("info");
		expect(h.lastNotice()[0]).toContain("/nightshift run [1-8]");

		for (const bad of ["run 0", "run 9", "run -1", "run 1.5", "run abc", "run 2 extra", "unknown"]) {
			await h.run(bad);
			expect(h.lastNotice()[1]).toBe("warning");
		}
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.runTask).not.toHaveBeenCalled();
	});
});

describe("/nightshift preconditions and policy", () => {
	it("requires autonomous mode, approved plan, non-archived plan, idle session, no running tasks, and interactive UI", async () => {
		const h = createHarness();

		// Non-autonomous modes
		for (const mode of ["direct", "guided"] as const) {
			h.saveFlow(makeFlow({ mode }));
			await h.run("run");
			expect(h.lastNotice()[1]).toBe("warning");
			expect(h.lastNotice()[0]).toContain('requires "autonomous"');
		}

		// Unapproved
		h.saveFlow(makeFlow({ approved: false }));
		await h.run("run");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("not approved");

		// Archived
		h.saveFlow(makeFlow({ archived: true }));
		await h.run("run");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("archived");

		// Not idle / pending messages
		h.saveFlow(makeFlow());
		h.setIdle(false);
		await h.run("run");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("not idle");

		h.setIdle(true);
		h.setPendingMessages(true);
		await h.run("run");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("not idle");
		h.setPendingMessages(false);

		// Already running task on board
		h.saveFlow(
			makeFlow({
				tasks: [makeTask({ id: "t-run", status: "running" }), makeTask({ id: "t2", areas: ["src/b.ts"] })],
			}),
		);
		await h.run("run");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("t-run");

		// Non-interactive UI
		const headless = createHarness({ hasUI: false });
		headless.saveFlow(makeFlow());
		await headless.run("run");
		expect(headless.lastNotice()[1]).toBe("warning");
		expect(headless.lastNotice()[0]).toContain("interactive UI");

		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.runTask).not.toHaveBeenCalled();
		expect(headless.runTask).not.toHaveBeenCalled();
	});

	it("enforces session concurrency policy cap for preview and run", async () => {
		let limit = 2;
		const h = createHarness({ nightshiftOptions: { maxConcurrency: () => limit } });
		h.saveFlow(
			makeFlow({
				tasks: [
					makeTask({ id: "t1", areas: ["src/a.ts"] }),
					makeTask({ id: "t2", areas: ["src/b.ts"] }),
					makeTask({ id: "t3", areas: ["src/c.ts"] }),
				],
			}),
		);

		await h.run("preview 3");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("exceeds session policy limit of 2");

		await h.run("run 3");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.runTask).not.toHaveBeenCalled();

		await h.run("run 2");
		expect(h.runTask).toHaveBeenCalledTimes(2);
		expect(h.loadFlow().tasks.map((t) => t.status)).toEqual(["review", "review", "todo"]);

		// Policy limit 0 disables execution
		limit = 0;
		await h.run("run 1");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("limit 0");
		expect(h.runTask).toHaveBeenCalledTimes(2);
	});

	it("skips confirmation when no ready conflict-free AFK tasks exist", async () => {
		const h = createHarness();
		h.saveFlow(
			makeFlow({
				tasks: [
					makeTask({ id: "h1", mode: "human", areas: ["docs/a.md"] }),
					makeTask({ id: "t2", dependsOn: ["h1"], areas: ["src/b.ts"] }),
				],
			}),
		);

		await h.run("run");
		expect(h.lastNotice()[1]).toBe("info");
		expect(h.lastNotice()[0]).toContain("No ready conflict-free AFK tasks");
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.runTask).not.toHaveBeenCalled();
	});
});

describe("/nightshift confirmation and bounded execution", () => {
	it("confirms exact tasks, persists running before dispatch, moves ok tasks to review with redacted evidence, and never auto-continues or auto-merges", async () => {
		const observedStatusesDuringRun: Record<string, Task["status"]> = {};
		const h = createHarness({
			run: async (task, ctx) => {
				const liveFlow = load(ctx);
				for (const item of liveFlow.tasks) {
					observedStatusesDuringRun[item.id] = item.status;
				}
				// Mutating the received task snapshot must not affect persisted state
				task.status = "done";
				task.title = "MUTATED";
				return {
					ok: true,
					evidence: [
						"vitest passed",
						"leaked openai sk-proj-abcdefghijklmnopqrstuvwxyz123456",
						"github ghp_abcdefghijklmnopqrstuvwxyz123456",
						"API_KEY=super_secret_token_value_123456",
					],
				};
			},
		});

		h.saveFlow(
			makeFlow({
				tasks: [
					makeTask({ id: "t1", title: "First task", areas: ["src/a.ts"] }),
					makeTask({ id: "t2", title: "Second task", areas: ["src/b.ts"] }),
				],
			}),
		);

		// Default concurrency is 1: only t1 is confirmed and dispatched; t2 stays todo
		await h.run("run");

		expect(h.confirm).toHaveBeenCalledTimes(1);
		const [confirmTitle, confirmBody] = h.confirm.mock.calls[0];
		expect(confirmTitle).toContain("1 task");
		expect(confirmBody).toContain("t1: First task");
		expect(confirmBody).toContain("src/a.ts");
		expect(confirmBody).not.toContain("t2: Second task");

		expect(observedStatusesDuringRun).toEqual({ t1: "running", t2: "todo" });
		expect(h.runTask).toHaveBeenCalledTimes(1);
		expect(h.sendUserMessage).not.toHaveBeenCalled();

		const after = h.loadFlow();
		expect(after.tasks[0].title).toBe("First task");
		expect(after.tasks[0].status).toBe("review");
		expect(after.tasks[1].status).toBe("todo");
		expect(after.tasks[0].evidence[0]).toBe("vitest passed");
		const joinedEvidence = after.tasks[0].evidence.join("\n");
		expect(joinedEvidence).toContain("[REDACTED_SECRET:openai-key]");
		expect(joinedEvidence).toContain("[REDACTED_SECRET:github-token]");
		expect(joinedEvidence).toContain("[REDACTED_SECRET:env-secret]");
		expect(joinedEvidence).not.toContain("sk-proj-");
		expect(joinedEvidence).not.toContain("ghp_");
		expect(joinedEvidence).not.toContain("super_secret_token_value_123456");
	});

	it("cancels without side effects when user declines confirmation or state changes during confirmation", async () => {
		const h = createHarness();
		h.saveFlow(makeFlow({ tasks: [makeTask({ id: "t1", areas: ["src/a.ts"] })] }));

		h.confirm.mockResolvedValueOnce(false);
		await h.run("run");
		expect(h.runTask).not.toHaveBeenCalled();
		expect(h.loadFlow().tasks[0].status).toBe("todo");

		// Mutate eligible task list while confirm dialog is open
		h.confirm.mockImplementationOnce(async () => {
			h.saveFlow(
				makeFlow({
					tasks: [makeTask({ id: "t1", title: "Changed title", areas: ["src/a.ts"] })],
				}),
			);
			return true;
		});
		await h.run("run");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("changed during confirmation");
		expect(h.runTask).not.toHaveBeenCalled();
		expect(h.loadFlow().tasks[0].status).toBe("todo");
	});

	it("runs bounded concurrent batch up to requested concurrency respecting conflict-free selection and handles mixed review/blocked/error outcomes", async () => {
		const h = createHarness({
			run: async (task) => {
				if (task.id === "t1") return { ok: true, evidence: ["ok-1"] };
				if (task.id === "t2") return { ok: false, evidence: ["failed check with AKIAIOSFODNN7EXAMPLE"] };
				throw new Error("boom with postgres://admin:supersecretpass@db.internal/app");
			},
		});

		h.saveFlow(
			makeFlow({
				tasks: [
					makeTask({ id: "t1", areas: ["src/a.ts"] }),
					makeTask({ id: "t2", areas: ["src/b.ts"] }),
					makeTask({ id: "t-conflict", areas: ["src/a.ts"] }),
					makeTask({ id: "t3", areas: ["src/c.ts"] }),
					makeTask({ id: "t4", areas: ["src/d.ts"] }),
				],
			}),
		);

		await h.run("run --concurrency 3");

		expect(h.runTask).toHaveBeenCalledTimes(3);
		const after = h.loadFlow();
		const byId = new Map(after.tasks.map((t) => [t.id, t]));
		expect(byId.get("t1")?.status).toBe("review");
		expect(byId.get("t1")?.evidence).toEqual(["ok-1"]);

		expect(byId.get("t2")?.status).toBe("blocked");
		expect(byId.get("t2")?.evidence[0]).toContain("[REDACTED_SECRET:aws-access-key]");
		expect(byId.get("t2")?.evidence[0]).not.toContain("AKIAIOSFODNN7EXAMPLE");

		expect(byId.get("t3")?.status).toBe("blocked");
		expect(byId.get("t3")?.evidence[0]).toContain("[REDACTED_SECRET:db-password]");
		expect(byId.get("t3")?.evidence[0]).not.toContain("supersecretpass");

		// Conflicting and beyond-limit tasks remain untouched
		expect(byId.get("t-conflict")?.status).toBe("todo");
		expect(byId.get("t4")?.status).toBe("todo");
	});

	it("prevents duplicate dispatch from overlapping /nightshift run invocations", async () => {
		const gate = createDeferred<{ ok: boolean; evidence: string[] }>();
		const h = createHarness({
			run: () => gate.promise,
		});
		h.saveFlow(makeFlow({ tasks: [makeTask({ id: "t1", areas: ["src/a.ts"] })] }));

		const first = h.run("run");
		await Promise.resolve();
		await Promise.resolve();

		// Second call while first batch is running is rejected immediately
		await h.run("run");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("already running");
		expect(h.runTask).toHaveBeenCalledTimes(1);

		gate.resolve({ ok: true, evidence: ["done once"] });
		await first;

		expect(h.runTask).toHaveBeenCalledTimes(1);
		expect(h.loadFlow().tasks[0].status).toBe("review");
	});
});

describe("/board reconcile", () => {
	function crashedBatch(options: Parameters<typeof createHarness>[0] = {}) {
		const h = createHarness(options);
		registerBoard(h.pi);
		h.saveFlow(
			makeFlow({
				tasks: [
					makeTask({ status: "running", evidence: ["prior"] }),
					makeTask({ id: "t2", status: "running", areas: ["src/b.ts"] }),
					makeTask({ id: "t3", status: "review" }),
				],
			}),
		);
		return { ...h, reconcile: () => h.commands.get("board")!("reconcile", h.ctx) };
	}

	it("requires confirmation after a crash, blocks the entire batch and never replays it", async () => {
		const h = crashedBatch();
		const before = h.loadFlow();
		await h.run("preview");
		await h.run("run");
		expect(h.confirm).not.toHaveBeenCalled();
		h.confirm.mockResolvedValueOnce(false);
		await h.reconcile();
		expect(h.loadFlow()).toEqual(before);
		await h.reconcile();
		expect(h.confirm.mock.calls[1][1]).toMatch(/t1[\s\S]*t2/);
		const after = h.loadFlow();
		expect(after.tasks.map((task) => task.status)).toEqual(["blocked", "blocked", "review"]);
		expect(after.tasks[0].evidence).toEqual(["prior", expect.stringContaining("orphaned")]);
		expect(after.tasks[2]).toEqual(before.tasks[2]);
		await h.run("run");
		expect(h.runTask).not.toHaveBeenCalled();
		expect(h.sendUserMessage).not.toHaveBeenCalled();
	});

	it("can release a running snapshot at the total text limit without dropping existing evidence", async () => {
		const h = crashedBatch();
		const tasks = Array.from({ length: 4 }, (_, index) =>
			makeTask({
				id: `t${index}`,
				title: "T",
				areas: ["a"],
				criteria: ["c"],
				status: "running",
				evidence: Array.from({ length: 64 }, (_, i) => (i === 0 ? "" : "x".repeat(2000))),
			}),
		);
		// Each task uses 126,005 characters, leaving 7,980 for the brief.
		h.saveFlow(makeFlow({ tasks, brief: "b".repeat(7980), prd: "" }));
		await h.reconcile();
		expect(h.loadFlow().tasks).toEqual(tasks.map((task) => ({ ...task, status: "blocked" })));
	});

	it("rejects headless, busy, aborted and stale confirmations", async () => {
		for (const options of [
			{ hasUI: false },
			{ idle: false },
			{ pendingMessages: true },
			{ signal: AbortSignal.abort() },
		]) {
			const h = crashedBatch(options);
			await h.reconcile();
			expect(h.confirm).not.toHaveBeenCalled();
			expect(h.loadFlow().tasks[0].status).toBe("running");
		}
		const h = crashedBatch();
		const original = h.loadFlow();
		h.confirm.mockImplementationOnce(async () => {
			h.saveFlow(original);
			return true;
		});
		await h.reconcile();
		expect(h.lastNotice()[0]).toContain("changed during confirmation");
		h.confirm.mockImplementationOnce(async () => {
			h.setPendingMessages(true);
			return true;
		});
		await h.reconcile();
		expect(h.loadFlow()).toEqual(original);
	});
});

describe("/nightshift interrupted and stale results", () => {
	it("marks tasks blocked on abort without hanging on orphaned run promises and ignores late resolutions", async () => {
		const controller = new AbortController();
		const orphaned = createDeferred<{ ok: boolean; evidence: string[] }>();
		const h = createHarness({
			signal: controller.signal,
			run: () => orphaned.promise,
		});
		h.saveFlow(makeFlow({ tasks: [makeTask({ id: "t1", areas: ["src/a.ts"] })] }));

		const pending = h.run("run");
		await Promise.resolve();
		await Promise.resolve();
		expect(h.loadFlow().tasks[0].status).toBe("running");

		controller.abort();
		await pending;

		const afterAbort = h.loadFlow();
		expect(afterAbort.tasks[0].status).toBe("blocked");
		expect(afterAbort.tasks[0].evidence.some((e) => e.includes("interrupted"))).toBe(true);

		// The dispatch branch remains protected until even an abort-ignoring worker stops.
		const blockedLeaf = h.sessionManager.getLeafId()!;
		const dispatchLeaf = h.sessionManager.getBranch().at(-2)!.id;
		h.sessionManager.branch(dispatchLeaf);
		h.setSignal(undefined);
		registerBoard(h.pi);
		await h.commands.get("board")!("reconcile", h.ctx);
		expect(h.confirm).toHaveBeenCalledTimes(1);
		expect(h.loadFlow().tasks[0].status).toBe("running");
		h.sessionManager.branch(blockedLeaf);

		// Late resolution after abort must not overwrite blocked state
		orphaned.resolve({ ok: true, evidence: ["late result"] });
		await Promise.resolve();
		await Promise.resolve();
		expect(h.loadFlow().tasks[0].status).toBe("blocked");
		expect(h.loadFlow().tasks[0].evidence).not.toContain("late result");
	});

	it("discards stale results if the session branch switched while tasks were running", async () => {
		const gate = createDeferred<{ ok: boolean; evidence: string[] }>();
		const h = createHarness({
			run: () => gate.promise,
		});
		h.saveFlow(makeFlow({ tasks: [makeTask({ id: "t1", areas: ["src/a.ts"] })] }));
		const preDispatchLeaf = h.sessionManager.getLeafId();
		expect(preDispatchLeaf).toBeTruthy();

		const pending = h.run("run");
		await Promise.resolve();
		await Promise.resolve();
		expect(h.loadFlow().tasks[0].status).toBe("running");

		const dispatchLeaf = h.sessionManager.getLeafId()!;
		registerBoard(h.pi);
		const board = h.commands.get("board")!;
		await board("reconcile", h.ctx);
		expect(h.confirm).toHaveBeenCalledTimes(1);
		expect(h.loadFlow().tasks[0].status).toBe("running");

		// Switch back to the earlier branch before dispatch
		h.sessionManager.branch(preDispatchLeaf!);
		expect(h.loadFlow().tasks[0].status).toBe("todo");

		gate.resolve({ ok: true, evidence: ["stale output"] });
		await pending;

		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("Discarded stale");
		expect(h.loadFlow().tasks[0].status).toBe("todo");
		expect(h.loadFlow().tasks[0].evidence).toEqual([]);

		h.sessionManager.branch(dispatchLeaf);
		await board("reconcile", h.ctx);
		expect(h.loadFlow().tasks[0].status).toBe("blocked");
		expect(h.loadFlow().tasks[0].evidence).not.toContain("stale output");
		expect(h.runTask).toHaveBeenCalledTimes(1);
	});

	it("discards stale results for externally modified tasks while persisting unaffected running tasks", async () => {
		const gate = createDeferred<{ ok: boolean; evidence: string[] }>();
		const h = createHarness({
			run: async (task) => {
				await gate.promise;
				return { ok: true, evidence: [`finished ${task.id}`] };
			},
		});

		h.saveFlow(
			makeFlow({
				tasks: [makeTask({ id: "t1", areas: ["src/a.ts"] }), makeTask({ id: "t2", areas: ["src/b.ts"] })],
			}),
		);

		const pending = h.run("run 2");
		await Promise.resolve();
		await Promise.resolve();

		// Externally reopen t1 while both t1 and t2 are in flight
		const mid = h.loadFlow();
		h.saveFlow({
			...mid,
			tasks: mid.tasks.map((t) => (t.id === "t1" ? { ...t, status: "todo", evidence: ["externally reopened"] } : t)),
		});

		gate.resolve({ ok: true, evidence: [] });
		await pending;

		const after = h.loadFlow();
		expect(after.tasks[0].status).toBe("todo");
		expect(after.tasks[0].evidence).toEqual(["externally reopened"]);
		expect(after.tasks[1].status).toBe("review");
		expect(after.tasks[1].evidence).toEqual(["finished t2"]);
		expect(h.lastNotice()[0]).toContain("Discarded stale results: t1");
	});
});
