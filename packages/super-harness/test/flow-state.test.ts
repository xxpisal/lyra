import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { FLOW_ENTRY_TYPE, type Flow, load, parseTasks, save, type Task } from "../src/flow/state.ts";

function createHarness() {
	const sessionManager = SessionManager.inMemory("/tmp/lyra-flow-test");
	const ctx = { sessionManager } as unknown as ExtensionContext;
	const pi = {
		appendEntry(customType: string, data?: unknown) {
			sessionManager.appendCustomEntry(customType, data);
		},
	} as unknown as ExtensionAPI;
	return { sessionManager, ctx, pi };
}

function sampleTask(overrides: Partial<Task> = {}): Task {
	return {
		id: "t1",
		title: "Implement state persistence",
		criteria: ["Loads and saves from branch custom entries"],
		dependsOn: [],
		areas: ["packages/super-harness/src/flow/state.ts"],
		mode: "afk",
		status: "todo",
		evidence: [],
		...overrides,
	};
}

function sampleFlow(overrides: Partial<Flow> = {}): Flow {
	return {
		mode: "guided",
		brief: "Add Lyra workflow persistence",
		prd: "Persist workflow state and approval in session branch entries.",
		tasks: [sampleTask()],
		approved: true,
		archived: false,
		...overrides,
	};
}

describe("flow state persistence", () => {
	it("returns a fresh default unapproved direct flow when no entry exists", () => {
		const { ctx, sessionManager } = createHarness();
		sessionManager.appendCustomEntry("unrelated:entry", { mode: "autonomous", approved: true });

		expect(load(ctx)).toEqual({
			mode: "direct",
			brief: "",
			prd: "",
			tasks: [],
			approved: false,
			archived: false,
		});
	});

	it("persists and reloads full workflow state and approval on the active branch", () => {
		const { ctx, pi, sessionManager } = createHarness();
		const flow = sampleFlow({
			mode: "autonomous",
			approved: true,
			archived: true,
			tasks: [
				sampleTask({ id: "setup", status: "done", evidence: ["vitest passed"] }),
				sampleTask({
					id: "verify",
					title: "Verify integration",
					dependsOn: ["setup"],
					mode: "human",
					status: "review",
					evidence: ["diff checked"],
				}),
			],
		});

		save(pi, flow);

		const entries = sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === FLOW_ENTRY_TYPE);
		expect(entries).toHaveLength(1);
		expect(load(ctx)).toEqual(flow);
	});

	it("isolates state per session branch and uses the newest entry on the active branch", () => {
		const { ctx, pi, sessionManager } = createHarness();
		const root = sessionManager.appendCustomEntry("root", {});
		const first = sampleFlow({ mode: "guided", approved: false, brief: "branch A v1" });
		save(pi, first);
		const branchALeaf = sessionManager.getLeafId()!;

		const second = sampleFlow({ mode: "autonomous", approved: true, brief: "branch A v2" });
		save(pi, second);
		expect(load(ctx)).toEqual(second);

		// Branch from root: no flow entry on branch B
		sessionManager.branch(root);
		expect(load(ctx)).toEqual({
			mode: "direct",
			brief: "",
			prd: "",
			tasks: [],
			approved: false,
			archived: false,
		});

		// Branch from first save: sees first, not second
		sessionManager.branch(branchALeaf);
		expect(load(ctx)).toEqual(first);
	});

	it("fails closed to fresh default direct unapproved when the newest entry is invalid", () => {
		const invalidEntries: unknown[] = [
			null,
			"corrupt",
			[],
			{ mode: "invalid", brief: "", prd: "", tasks: [], approved: true, archived: false },
			{ mode: "guided", brief: "", prd: "", tasks: [], approved: "yes", archived: false },
			{ mode: "guided", brief: "x".repeat(32_001), prd: "", tasks: [], approved: true, archived: false },
			{ mode: "guided", brief: "", prd: "x".repeat(128_001), tasks: [], approved: true, archived: false },
			{
				mode: "guided",
				brief: "",
				prd: "",
				tasks: [sampleTask({ id: "../bad" })],
				approved: true,
				archived: false,
			},
			{
				mode: "guided",
				brief: "",
				prd: "",
				tasks: [sampleTask({ id: "a", dependsOn: ["b"] }), sampleTask({ id: "b", dependsOn: ["a"] })],
				approved: true,
				archived: false,
			},
			{
				mode: "guided",
				brief: "",
				prd: "",
				tasks: [sampleTask({ id: "a", dependsOn: ["missing"] })],
				approved: true,
				archived: false,
			},
			{
				mode: "guided",
				brief: "",
				prd: "",
				tasks: [sampleTask({ criteria: [] })],
				approved: true,
				archived: false,
			},
			{
				mode: "guided",
				brief: "",
				prd: "",
				tasks: [{ ...sampleTask(), status: "bogus" }],
				approved: true,
				archived: false,
			},
		];

		for (const bad of invalidEntries) {
			const { ctx, pi, sessionManager } = createHarness();
			save(pi, sampleFlow({ approved: true, mode: "autonomous" }));
			sessionManager.appendCustomEntry(FLOW_ENTRY_TYPE, bad);

			// Must NOT fall back to the earlier valid approved flow.
			expect(load(ctx)).toEqual({
				mode: "direct",
				brief: "",
				prd: "",
				tasks: [],
				approved: false,
				archived: false,
			});
		}
	});

	it("isolates saved and loaded flows from external mutations", () => {
		const { ctx, pi } = createHarness();
		const flow = sampleFlow();
		save(pi, flow);

		flow.approved = false;
		flow.tasks[0].criteria.push("mutated after save");

		const loaded = load(ctx);
		expect(loaded.approved).toBe(true);
		expect(loaded.tasks[0].criteria).toEqual(["Loads and saves from branch custom entries"]);

		loaded.mode = "direct";
		loaded.tasks[0].evidence.push("mutated after load");
		expect(load(ctx).mode).toBe("guided");
		expect(load(ctx).tasks[0].evidence).toEqual([]);
	});

	it("rejects invalid or oversized flows on save without appending an entry", () => {
		const { pi, sessionManager } = createHarness();
		expect(() => save(pi, sampleFlow({ brief: "x".repeat(32_001) }))).toThrow(/Brief/);
		expect(() => save(pi, sampleFlow({ tasks: [sampleTask({ id: "../escape" })] }))).toThrow(/Unsafe task id/);
		expect(() => save(pi, sampleFlow({ tasks: [sampleTask({ id: "a", dependsOn: ["a"] })] }))).toThrow(/cycle/i);
		expect(sessionManager.getBranch()).toHaveLength(0);
	});
});

describe("parseTasks", () => {
	it("parses a valid draft task DAG and initializes status to todo and evidence to empty", () => {
		const raw = JSON.stringify([
			{
				id: "t1",
				title: "  Design schema  ",
				criteria: ["  Types exported  "],
				dependsOn: [],
				areas: ["  src/flow/state.ts  "],
				mode: "afk",
			},
			{
				id: "t2",
				title: "Add tests",
				criteria: ["Tests pass"],
				dependsOn: ["t1"],
				areas: ["test/flow-state.test.ts"],
				mode: "human",
				// Even if a draft tries to smuggle status or evidence, parseTasks initializes todo/[].
				status: "done",
				evidence: ["fake"],
			},
			{
				id: "t3_final-check",
				title: "Final check",
				criteria: ["All checks green"],
				dependsOn: ["t1", "t2"],
				areas: ["packages/super-harness"],
				mode: "afk",
			},
		]);

		expect(parseTasks(raw)).toEqual([
			{
				id: "t1",
				title: "Design schema",
				criteria: ["Types exported"],
				dependsOn: [],
				areas: ["src/flow/state.ts"],
				mode: "afk",
				status: "todo",
				evidence: [],
			},
			{
				id: "t2",
				title: "Add tests",
				criteria: ["Tests pass"],
				dependsOn: ["t1"],
				areas: ["test/flow-state.test.ts"],
				mode: "human",
				status: "todo",
				evidence: [],
			},
			{
				id: "t3_final-check",
				title: "Final check",
				criteria: ["All checks green"],
				dependsOn: ["t1", "t2"],
				areas: ["packages/super-harness"],
				mode: "afk",
				status: "todo",
				evidence: [],
			},
		]);
		expect(parseTasks("[]")).toEqual([]);
	});

	it("rejects malformed JSON and invalid shapes", () => {
		expect(() => parseTasks("{not json")).toThrow(/Malformed/);
		expect(() => parseTasks("{}")).toThrow(/array/);
		expect(() => parseTasks("null")).toThrow(/array/);
		expect(() => parseTasks("[42]")).toThrow(/object/);
		expect(() =>
			parseTasks(
				JSON.stringify([{ id: "t1", title: "   ", criteria: ["ok"], dependsOn: [], areas: ["a"], mode: "afk" }]),
			),
		).toThrow(/title/);
		expect(() =>
			parseTasks(
				JSON.stringify([{ id: "t1", title: "ok", criteria: ["ok"], dependsOn: [], areas: ["a"], mode: "auto" }]),
			),
		).toThrow(/mode/);
	});

	it("rejects unsafe task ids", () => {
		const unsafeIds = [
			"",
			"../escape",
			"a/b",
			"a\\b",
			"has space",
			".hidden",
			"__proto__",
			"-leading",
			"bad;cmd",
			"a".repeat(65),
		];
		for (const id of unsafeIds) {
			const raw = JSON.stringify([
				{ id, title: "Task", criteria: ["ok"], dependsOn: [], areas: ["src"], mode: "afk" },
			]);
			expect(() => parseTasks(raw)).toThrow(/Unsafe task id/);
		}
	});

	it("rejects duplicate task ids", () => {
		const raw = JSON.stringify([
			{ id: "dup", title: "One", criteria: ["c1"], dependsOn: [], areas: ["a1"], mode: "afk" },
			{ id: "dup", title: "Two", criteria: ["c2"], dependsOn: [], areas: ["a2"], mode: "human" },
		]);
		expect(() => parseTasks(raw)).toThrow(/Duplicate task id/);
	});

	it("rejects missing dependencies", () => {
		const raw = JSON.stringify([
			{ id: "t1", title: "One", criteria: ["c1"], dependsOn: ["ghost"], areas: ["a1"], mode: "afk" },
		]);
		expect(() => parseTasks(raw)).toThrow(/missing task/);
	});

	it("rejects self-cycles and multi-node dependency cycles", () => {
		const selfCycle = JSON.stringify([
			{ id: "a", title: "A", criteria: ["c"], dependsOn: ["a"], areas: ["x"], mode: "afk" },
		]);
		expect(() => parseTasks(selfCycle)).toThrow(/cycle/i);

		const twoCycle = JSON.stringify([
			{ id: "a", title: "A", criteria: ["c"], dependsOn: ["b"], areas: ["x"], mode: "afk" },
			{ id: "b", title: "B", criteria: ["c"], dependsOn: ["a"], areas: ["x"], mode: "afk" },
		]);
		expect(() => parseTasks(twoCycle)).toThrow(/cycle/i);

		const threeCycleWithRoot = JSON.stringify([
			{ id: "root", title: "Root", criteria: ["c"], dependsOn: [], areas: ["x"], mode: "afk" },
			{ id: "a", title: "A", criteria: ["c"], dependsOn: ["c"], areas: ["x"], mode: "afk" },
			{ id: "b", title: "B", criteria: ["c"], dependsOn: ["a"], areas: ["x"], mode: "afk" },
			{ id: "c", title: "C", criteria: ["c"], dependsOn: ["b"], areas: ["x"], mode: "afk" },
		]);
		expect(() => parseTasks(threeCycleWithRoot)).toThrow(/cycle/i);
	});

	it("rejects empty or whitespace-only criteria and areas", () => {
		const emptyCriteria = JSON.stringify([
			{ id: "t1", title: "One", criteria: [], dependsOn: [], areas: ["a1"], mode: "afk" },
		]);
		expect(() => parseTasks(emptyCriteria)).toThrow(/criteria/);

		const blankCriterion = JSON.stringify([
			{ id: "t1", title: "One", criteria: ["   "], dependsOn: [], areas: ["a1"], mode: "afk" },
		]);
		expect(() => parseTasks(blankCriterion)).toThrow(/criterion/);

		const emptyAreas = JSON.stringify([
			{ id: "t1", title: "One", criteria: ["c1"], dependsOn: [], areas: [], mode: "afk" },
		]);
		expect(() => parseTasks(emptyAreas)).toThrow(/areas/);

		const blankArea = JSON.stringify([
			{ id: "t1", title: "One", criteria: ["c1"], dependsOn: [], areas: [""], mode: "afk" },
		]);
		expect(() => parseTasks(blankArea)).toThrow(/area/);
	});

	it("enforces size bounds on raw JSON and task counts", () => {
		expect(() => parseTasks(" ".repeat(256_001))).toThrow(/maximum size/);

		const tooMany = Array.from({ length: 101 }, (_, i) => ({
			id: `t${i}`,
			title: `Task ${i}`,
			criteria: ["c"],
			dependsOn: [],
			areas: ["a"],
			mode: "afk",
		}));
		expect(() => parseTasks(JSON.stringify(tooMany))).toThrow(/maximum of 100/);
	});
});
