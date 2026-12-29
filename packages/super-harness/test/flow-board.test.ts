import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { ready, registerBoard } from "../src/flow/board.ts";
import { type Flow, load, save, type Task } from "../src/flow/state.ts";

type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];

function createHarness(options: { idle?: boolean; pendingMessages?: boolean } = {}) {
	const sessionManager = SessionManager.inMemory("/tmp/lyra-board-test");
	const commands = new Map<string, CommandHandler>();
	const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();
	const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();

	const pi = {
		registerCommand(name: string, def: { handler: CommandHandler }) {
			commands.set(name, def.handler);
		},
		appendEntry(customType: string, data?: unknown) {
			sessionManager.appendCustomEntry(customType, data);
		},
		sendUserMessage,
	} as unknown as ExtensionAPI;

	registerBoard(pi);

	let idle = options.idle ?? true;
	let pendingMessages = options.pendingMessages ?? false;
	const ctx = {
		cwd: "/tmp/lyra-board-test",
		hasUI: true,
		sessionManager,
		isIdle: () => idle,
		hasPendingMessages: () => pendingMessages,
		ui: { notify },
	} as unknown as ExtensionCommandContext;

	return {
		pi,
		ctx,
		commands,
		sendUserMessage,
		notify,
		setIdle(value: boolean) {
			idle = value;
		},
		setPendingMessages(value: boolean) {
			pendingMessages = value;
		},
		run(args = "") {
			const handler = commands.get("board");
			if (!handler) throw new Error("Command /board not registered");
			return handler(args, ctx);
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
		title: "Task 1",
		criteria: ["Acceptance criterion"],
		dependsOn: [],
		areas: ["packages/super-harness/src/flow/board.ts"],
		mode: "afk",
		status: "todo",
		evidence: [],
		...overrides,
	};
}

function makeFlow(overrides: Partial<Flow> = {}): Flow {
	return {
		mode: "guided",
		brief: "Implement Lyra board",
		prd: "Deterministic readiness and /board command.",
		tasks: [makeTask()],
		approved: true,
		archived: false,
		...overrides,
	};
}

describe("ready", () => {
	it("returns empty when flow is unapproved, archived, or limit is non-positive", () => {
		const approvedFlow = makeFlow({ approved: true, archived: false });
		expect(ready(makeFlow({ approved: false }), 10)).toEqual([]);
		expect(ready(makeFlow({ approved: true, archived: true }), 10)).toEqual([]);
		expect(ready(approvedFlow, 0)).toEqual([]);
		expect(ready(approvedFlow, -2)).toEqual([]);
		expect(ready(approvedFlow, Number.NaN)).toEqual([]);
		expect(ready(approvedFlow, 0.5)).toEqual([]);
	});

	it("returns independent AFK todo tasks with done dependencies in stable order up to limit", () => {
		const flow = makeFlow({
			tasks: [
				makeTask({ id: "done-1", status: "done", areas: ["src/core.ts"] }),
				makeTask({ id: "human-1", mode: "human", status: "todo", areas: ["src/human.ts"] }),
				makeTask({ id: "rev-1", status: "review", areas: ["src/rev.ts"] }),
				makeTask({ id: "blk-1", status: "blocked", areas: ["src/blk.ts"] }),
				makeTask({ id: "wait-dep", dependsOn: ["rev-1"], areas: ["src/wait.ts"] }),
				makeTask({ id: "ready-1", dependsOn: ["done-1"], areas: ["src/a.ts"] }),
				makeTask({ id: "ready-2", dependsOn: [], areas: ["src/b.ts"] }),
				makeTask({ id: "ready-3", dependsOn: ["done-1"], areas: ["src/c.ts"] }),
			],
		});

		expect(ready(flow, 10).map((t) => t.id)).toEqual(["ready-1", "ready-2", "ready-3"]);
		expect(ready(flow, 2).map((t) => t.id)).toEqual(["ready-1", "ready-2"]);
		expect(ready(flow, 1).map((t) => t.id)).toEqual(["ready-1"]);
	});

	it("excludes tasks with missing or non-done dependencies", () => {
		const flow = makeFlow({
			tasks: [
				makeTask({ id: "d-todo", status: "todo", areas: ["src/d1.ts"] }),
				makeTask({ id: "d-run", status: "running", areas: ["src/d2.ts"] }),
				makeTask({ id: "d-blk", status: "blocked", areas: ["src/d3.ts"] }),
				makeTask({ id: "t-todo-dep", dependsOn: ["d-todo"], areas: ["src/x1.ts"] }),
				makeTask({ id: "t-run-dep", dependsOn: ["d-run"], areas: ["src/x2.ts"] }),
				makeTask({ id: "t-blk-dep", dependsOn: ["d-blk"], areas: ["src/x3.ts"] }),
				makeTask({ id: "t-missing-dep", dependsOn: ["ghost"], areas: ["src/x4.ts"] }),
			],
		});

		expect(ready(flow, 10).map((t) => t.id)).toEqual(["d-todo"]);
	});

	it("respects overlapping area paths across running tasks and earlier selected tasks", () => {
		const flow = makeFlow({
			tasks: [
				makeTask({ id: "running-dir", status: "running", areas: ["packages/super-harness/src/flow"] }),
				makeTask({ id: "running-human", mode: "human", status: "running", areas: ["docs/spec.md"] }),
				makeTask({ id: "overlap-child", areas: ["./packages/super-harness/src/flow/board.ts"] }),
				makeTask({ id: "overlap-parent", areas: ["packages/super-harness/src"] }),
				makeTask({ id: "overlap-human-running", areas: ["docs\\spec.md"] }),
				makeTask({ id: "sibling-prefix-ok", areas: ["packages/super-harness/src/flow-extra/a.ts"] }),
				makeTask({ id: "selected-glob", areas: ["packages/ui/components/**"] }),
				makeTask({ id: "overlap-selected-glob", areas: ["packages/ui/components/button.ts"] }),
				makeTask({ id: "selected-other", areas: ["packages/ui/theme.ts"] }),
			],
		});

		expect(ready(flow, 10).map((t) => t.id)).toEqual(["sibling-prefix-ok", "selected-glob", "selected-other"]);
	});

	it("treats root-wide area paths as overlapping all other areas", () => {
		const flow = makeFlow({
			tasks: [makeTask({ id: "root-task", areas: ["."] }), makeTask({ id: "specific-task", areas: ["src/a.ts"] })],
		});
		expect(ready(flow, 10).map((t) => t.id)).toEqual(["root-task"]);

		const runningRoot = makeFlow({
			tasks: [
				makeTask({ id: "root-run", status: "running", areas: ["**"] }),
				makeTask({ id: "specific-task", areas: ["src/a.ts"] }),
			],
		});
		expect(ready(runningRoot, 10)).toEqual([]);
	});
});

describe("registerBoard /board display", () => {
	it("registers /board and displays dependencies, ready, blocked, review, human tasks, and evidence without model calls", async () => {
		const h = createHarness();
		expect([...h.commands.keys()]).toEqual(["board"]);

		h.saveFlow(
			makeFlow({
				tasks: [
					makeTask({
						id: "t-done",
						title: "Core state",
						status: "done",
						areas: ["src/state.ts"],
						evidence: ["unit ok"],
					}),
					makeTask({
						id: "t-ready",
						title: "Board logic",
						dependsOn: ["t-done"],
						areas: ["src/board.ts"],
					}),
					makeTask({
						id: "t-overlap",
						title: "Board follow-up",
						dependsOn: ["t-done"],
						areas: ["src/board.ts"],
					}),
					makeTask({
						id: "t-review",
						title: "Verify CLI",
						status: "review",
						areas: ["src/cli.ts"],
						criteria: ["Help text matches spec"],
						evidence: ["ran vitest"],
					}),
					makeTask({
						id: "t-human",
						title: "Sign off UX",
						mode: "human",
						dependsOn: ["t-done"],
						areas: ["docs/ux.md"],
						criteria: ["UX reviewed"],
					}),
					makeTask({
						id: "t-blocked",
						title: "Wait for API",
						status: "blocked",
						areas: ["src/api.ts"],
						evidence: ["blocked: upstream schema pending"],
					}),
				],
			}),
		);

		await h.run("");
		const [text, level] = h.lastNotice();
		expect(level).toBe("info");
		expect(text).toContain("approved (plan only, no execution authority)");
		expect(text).toContain("Ready (AFK):");
		expect(text).toContain("t-ready [afk/todo]");
		expect(text).toContain("deps: t-done:done");
		expect(text).toContain("Review (awaiting human acceptance):");
		expect(text).toContain("t-review [afk/review]");
		expect(text).toContain("evidence: ran vitest");
		expect(text).toContain("Human Tasks:");
		expect(text).toContain("t-human [human/todo]");
		expect(text).toContain("deps ready");
		expect(text).toContain("Blocked:");
		expect(text).toContain("t-blocked [afk/blocked]");
		expect(text).toContain("Waiting (AFK):");
		expect(text).toContain("area overlap with: t-ready");
		expect(text).toContain("Done:");
		expect(text).toContain("t-done [afk/done]");
		expect(h.sendUserMessage).not.toHaveBeenCalled();

		await h.run("show t-review");
		const [detail] = h.lastNotice();
		expect(detail).toContain("Task t-review [afk/review]: Verify CLI");
		expect(detail).toContain("Help text matches spec");
		expect(detail).toContain("ran vitest");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
	});

	it("allows read-only /board display while tasks are running", async () => {
		const h = createHarness({ idle: false });
		h.saveFlow(makeFlow({ tasks: [makeTask({ id: "t-run", status: "running" })] }));

		await h.run("");
		const [text, level] = h.lastNotice();
		expect(level).toBe("info");
		expect(text).toContain("Running:");
		expect(text).toContain("t-run [afk/running]");
	});
});

describe("/board approve and archive", () => {
	it("explicitly approves plan without execution and rejects empty or archived plans", async () => {
		const h = createHarness();
		await h.run("approve");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.loadFlow().approved).toBe(false);

		h.saveFlow(makeFlow({ approved: false }));
		expect(ready(h.loadFlow(), 5)).toEqual([]);

		await h.run("approve");
		expect(h.loadFlow().approved).toBe(true);
		expect(h.lastNotice()[0]).toContain("does not execute tasks");
		expect(h.lastNotice()[0]).toContain("t1");
		expect(ready(h.loadFlow(), 5).map((t) => t.id)).toEqual(["t1"]);
		expect(h.sendUserMessage).not.toHaveBeenCalled();
	});

	it("archives a plan, clears approval, excludes it from ready, and blocks edits", async () => {
		const h = createHarness();
		h.saveFlow(makeFlow({ approved: true }));

		await h.run("archive");
		const archived = h.loadFlow();
		expect(archived.archived).toBe(true);
		expect(archived.approved).toBe(false);
		expect(ready(archived, 5)).toEqual([]);

		await h.run("approve");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.loadFlow().approved).toBe(false);

		await h.run("block t1 nope");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.loadFlow().tasks[0].status).toBe("todo");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
	});
});

describe("/board transitions and human acceptance", () => {
	it("requires reopening descendants first, including review tasks, without changing evidence on refusal", async () => {
		const h = createHarness();
		const initial = makeFlow({
			tasks: [
				makeTask({ id: "base", status: "done", evidence: ["accepted"] }),
				makeTask({ id: "middle", status: "done", dependsOn: ["base"] }),
				makeTask({ id: "leaf", status: "review", dependsOn: ["middle"] }),
			],
		});
		h.saveFlow(initial);
		await h.run("reopen base invalidated");
		expect(h.lastNotice()[0]).toContain("leaf");
		await h.run("block base invalidated");
		await h.run("reopen middle");
		expect(h.loadFlow()).toEqual(initial);
		for (const id of ["leaf", "middle", "base"]) await h.run(`reopen ${id}`);
		expect(h.loadFlow().tasks.map((task) => task.status)).toEqual(["todo", "todo", "todo"]);
		expect(ready(h.loadFlow(), 3).map((task) => task.id)).toEqual(["base"]);
	});

	it("checks transitive prerequisites on old boards for readiness, human review and acceptance", async () => {
		const h = createHarness();
		const initial = makeFlow({
			tasks: [
				makeTask({ id: "root", status: "blocked" }),
				makeTask({ id: "mid", status: "done", dependsOn: ["root"] }),
				makeTask({ id: "afk", dependsOn: ["mid"] }),
				makeTask({ id: "human", mode: "human", dependsOn: ["mid"] }),
				makeTask({ id: "reviewed", status: "review", dependsOn: ["mid"] }),
			],
		});
		h.saveFlow(initial);
		expect(ready(h.loadFlow(), 5)).toEqual([]);
		for (const command of ["review human", "done human", "accept reviewed"]) {
			await h.run(command);
			expect(h.lastNotice()[0]).toContain("root");
		}
		expect(h.loadFlow()).toEqual(initial);
	});

	it("handles human acceptance of review tasks, human task transitions, block, reopen, and evidence", async () => {
		const h = createHarness();
		h.saveFlow(
			makeFlow({
				tasks: [
					makeTask({ id: "t1", status: "review", areas: ["src/a.ts"], evidence: ["tests green"] }),
					makeTask({ id: "t2", mode: "human", dependsOn: ["t1"], areas: ["docs/a.md"] }),
					makeTask({ id: "t3", mode: "afk", dependsOn: ["t2"], areas: ["src/b.ts"] }),
				],
			}),
		);

		// Cannot transition t2 before dependency t1 is done
		await h.run("review t2 draft checked");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.loadFlow().tasks[1].status).toBe("todo");

		// Cannot accept AFK todo task directly
		await h.run("accept t3");
		expect(h.lastNotice()[1]).toBe("warning");

		// Accept AFK task in review -> done with evidence
		await h.run("accept t1 human verified");
		expect(h.loadFlow().tasks[0].status).toBe("done");
		expect(h.loadFlow().tasks[0].evidence).toEqual(["tests green", "human verified"]);
		expect(h.loadFlow().approved).toBe(true);

		// Human task todo -> review -> done
		await h.run("review t2 ready for signoff");
		expect(h.loadFlow().tasks[1].status).toBe("review");
		expect(h.loadFlow().tasks[1].evidence).toEqual(["ready for signoff"]);

		await h.run("done t2 signed off");
		expect(h.loadFlow().tasks[1].status).toBe("done");
		expect(h.loadFlow().tasks[1].evidence).toEqual(["ready for signoff", "signed off"]);

		// Now dependent AFK task t3 is ready
		expect(ready(h.loadFlow(), 5).map((t) => t.id)).toEqual(["t3"]);

		// Block and reopen t3
		await h.run("block t3 waiting on fixture");
		expect(h.loadFlow().tasks[2].status).toBe("blocked");
		expect(h.loadFlow().tasks[2].evidence).toEqual(["blocked: waiting on fixture"]);
		expect(ready(h.loadFlow(), 5)).toEqual([]);

		await h.run("reopen t3 fixture added");
		expect(h.loadFlow().tasks[2].status).toBe("todo");
		expect(h.loadFlow().tasks[2].evidence).toEqual(["blocked: waiting on fixture", "reopened: fixture added"]);
		expect(ready(h.loadFlow(), 5).map((t) => t.id)).toEqual(["t3"]);

		// Record standalone evidence
		await h.run("evidence t3 bench baseline recorded");
		expect(h.loadFlow().tasks[2].evidence).toContain("bench baseline recorded");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
	});

	it("forbids /board review on AFK tasks and /board block on done tasks", async () => {
		const h = createHarness();
		h.saveFlow(
			makeFlow({
				tasks: [
					makeTask({ id: "afk-1", status: "todo", areas: ["src/a.ts"] }),
					makeTask({ id: "done-1", status: "done", areas: ["src/b.ts"] }),
				],
			}),
		);

		await h.run("review afk-1");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.loadFlow().tasks[0].status).toBe("todo");

		await h.run("block done-1");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.loadFlow().tasks[1].status).toBe("done");
	});
});

describe("/board qa follow-up and approval invalidation", () => {
	it("adds shorthand QA follow-up task and invalidates plan approval", async () => {
		const h = createHarness();
		h.saveFlow(
			makeFlow({
				approved: true,
				tasks: [makeTask({ id: "slice-1", status: "done", areas: ["src/flow/board.ts"], evidence: ["ok"] })],
			}),
		);

		await h.run("qa slice-1 Handle empty area path edge case");
		const updated = h.loadFlow();
		expect(updated.approved).toBe(false);
		expect(ready(updated, 5)).toEqual([]);
		expect(updated.tasks).toHaveLength(2);
		expect(updated.tasks[0]).toMatchObject({ id: "slice-1", status: "done", evidence: ["ok"] });
		expect(updated.tasks[1]).toEqual({
			id: "slice-1-qa-1",
			title: "Handle empty area path edge case",
			criteria: ["QA follow-up for slice-1: Handle empty area path edge case"],
			dependsOn: ["slice-1"],
			areas: ["src/flow/board.ts"],
			mode: "afk",
			status: "todo",
			evidence: [],
		});
		expect(h.lastNotice()[0]).toContain("approval invalidated");
		expect(h.sendUserMessage).not.toHaveBeenCalled();

		// Re-approving makes the new QA task ready since slice-1 is done
		await h.run("approve");
		expect(ready(h.loadFlow(), 5).map((t) => t.id)).toEqual(["slice-1-qa-1"]);
	});

	it("adds JSON QA follow-up via parseTasks, rejects invalid drafts, and invalidates approval", async () => {
		const h = createHarness();
		h.saveFlow(
			makeFlow({
				approved: true,
				tasks: [makeTask({ id: "t1", status: "done", areas: ["src/a.ts"], evidence: ["verified"] })],
			}),
		);

		// Invalid JSON and duplicate ID are rejected without mutating state or approval
		await h.run("qa {bad");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.loadFlow().approved).toBe(true);
		expect(h.loadFlow().tasks).toHaveLength(1);

		await h.run('qa [{"id":"t1","title":"Dup","criteria":["c"],"dependsOn":[],"areas":["src/b.ts"],"mode":"afk"}]');
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("Duplicate task id");
		expect(h.loadFlow().approved).toBe(true);

		// Valid JSON array referencing existing task t1 succeeds and invalidates approval
		await h.run(
			'qa [{"id":"qa-2","title":"Add regression test","criteria":["Test passes"],"dependsOn":["t1"],"areas":["test/a.test.ts"],"mode":"human"}]',
		);
		const updated = h.loadFlow();
		expect(updated.approved).toBe(false);
		expect(updated.tasks).toHaveLength(2);
		expect(updated.tasks[0]).toMatchObject({ id: "t1", status: "done", evidence: ["verified"] });
		expect(updated.tasks[1]).toEqual({
			id: "qa-2",
			title: "Add regression test",
			criteria: ["Test passes"],
			dependsOn: ["t1"],
			areas: ["test/a.test.ts"],
			mode: "human",
			status: "todo",
			evidence: [],
		});
	});
});

describe("running work guards", () => {
	it("blocks all mutating /board edits while a task is running, session is busy, or messages are pending", async () => {
		const h = createHarness();
		const initial = makeFlow({
			approved: true,
			tasks: [
				makeTask({ id: "t-run", status: "running", areas: ["src/a.ts"] }),
				makeTask({ id: "t-rev", status: "review", areas: ["src/b.ts"] }),
				makeTask({ id: "t-hum", mode: "human", status: "todo", areas: ["src/c.ts"] }),
			],
		});
		h.saveFlow(initial);

		const mutatingCommands = [
			"approve",
			"archive",
			"accept t-rev",
			"done t-hum",
			"review t-hum",
			"block t-rev",
			"reopen t-rev",
			"evidence t-rev note",
			"qa t-rev Fix bug",
		];

		for (const cmd of mutatingCommands) {
			await h.run(cmd);
			expect(h.lastNotice()[1]).toBe("warning");
			expect(h.lastNotice()[0]).toContain("t-run");
		}
		expect(h.loadFlow()).toEqual(initial);

		// Clear running task, then verify !isIdle() and hasPendingMessages() also block edits
		const idleFlow = makeFlow({ approved: false, tasks: [makeTask({ id: "t1", status: "todo" })] });
		h.saveFlow(idleFlow);

		h.setIdle(false);
		await h.run("approve");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.loadFlow().approved).toBe(false);

		h.setIdle(true);
		h.setPendingMessages(true);
		await h.run("approve");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.loadFlow().approved).toBe(false);
		expect(h.sendUserMessage).not.toHaveBeenCalled();
	});
});
