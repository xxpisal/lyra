import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerPlanning } from "../src/flow/planning.ts";
import { type Flow, load, save, type Task } from "../src/flow/state.ts";

type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];

function createHarness(
	options: { hasUI?: boolean; idle?: boolean; pendingMessages?: boolean; signal?: AbortSignal } = {},
) {
	const sessionManager = SessionManager.inMemory("/tmp/lyra-planning-test");
	const commands = new Map<string, CommandHandler>();
	const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();
	const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);

	const pi = {
		registerCommand(name: string, def: { handler: CommandHandler }) {
			commands.set(name, def.handler);
		},
		appendEntry(customType: string, data?: unknown) {
			sessionManager.appendCustomEntry(customType, data);
		},
		sendUserMessage,
	} as unknown as ExtensionAPI;

	registerPlanning(pi);

	let idle = options.idle ?? true;
	let pendingMessages = options.pendingMessages ?? false;
	const ctx = {
		cwd: "/tmp/lyra-planning-test",
		hasUI: options.hasUI ?? true,
		signal: options.signal,
		sessionManager,
		isIdle: () => idle,
		hasPendingMessages: () => pendingMessages,
		ui: { notify, confirm },
	} as unknown as ExtensionCommandContext;

	return {
		pi,
		ctx,
		commands,
		sendUserMessage,
		notify,
		confirm,
		setIdle(value: boolean) {
			idle = value;
		},
		setPendingMessages(value: boolean) {
			pendingMessages = value;
		},
		run(name: string, args: string, overrideCtx?: ExtensionCommandContext) {
			const handler = commands.get(name);
			if (!handler) throw new Error(`Command /${name} not registered`);
			return handler(args, overrideCtx ?? ctx);
		},
		loadFlow() {
			return load(ctx as unknown as ExtensionContext);
		},
		saveFlow(flow: Flow) {
			save(pi, flow);
		},
	};
}

function sampleTask(overrides: Partial<Task> = {}): Task {
	return {
		id: "slice-1",
		title: "Initial vertical slice",
		criteria: ["Demo works end to end"],
		dependsOn: [],
		areas: ["packages/super-harness/src/flow/planning.ts"],
		mode: "afk",
		status: "todo",
		evidence: [],
		...overrides,
	};
}

function sampleFlow(overrides: Partial<Flow> = {}): Flow {
	return {
		mode: "guided",
		brief: "Build Lyra planning commands",
		prd: "Scoped PRD content",
		tasks: [sampleTask()],
		approved: true,
		archived: false,
		...overrides,
	};
}

describe("registerPlanning", () => {
	it("registers /grill, /prd, and /slice commands", () => {
		const { commands } = createHarness();
		expect([...commands.keys()].sort()).toEqual(["grill", "prd", "slice"]);
	});
});

describe("/grill", () => {
	it("starts a repo-grounded adaptive one-question interview and saves brief", async () => {
		const h = createHarness();
		await h.run("grill", "Add keyboard shortcut customization");

		expect(h.loadFlow()).toEqual({
			mode: "direct",
			brief: "Add keyboard shortcut customization",
			prd: "",
			tasks: [],
			approved: false,
			archived: false,
		});
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		const prompt = h.sendUserMessage.mock.calls[0][0] as string;
		expect(prompt).toContain("Add keyboard shortcut customization");
		expect(prompt).toMatch(/explore the repository first/i);
		expect(prompt).toMatch(/one focused question at a time/i);
		expect(prompt).toMatch(/recommendation/i);
		expect(prompt).toMatch(/stop criteria/i);
		expect(prompt).toMatch(/do not create remote issues/i);
	});

	it("warns on bare /grill when no active brief exists, and continues when brief exists", async () => {
		const h = createHarness();
		await h.run("grill", "");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("/grill <topic>"), "warning");

		h.saveFlow(sampleFlow({ prd: "Draft PRD", tasks: [], approved: false }));
		await h.run("grill", "");
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		const prompt = h.sendUserMessage.mock.calls[0][0] as string;
		expect(prompt).toContain("Build Lyra planning commands");
		expect(prompt).toContain("Draft PRD");
	});

	it("guards destructive overwrite of an active plan", async () => {
		const h = createHarness();
		const existing = sampleFlow();
		h.saveFlow(existing);

		// Fails closed without interactive UI
		await h.run("grill", "Different topic", { ...h.ctx, hasUI: false } as ExtensionCommandContext);
		expect(h.loadFlow()).toEqual(existing);
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("interactive UI"), "warning");

		// Declining confirmation leaves existing plan intact
		h.confirm.mockResolvedValueOnce(false);
		await h.run("grill", "Different topic");
		expect(h.confirm).toHaveBeenCalledTimes(1);
		expect(h.loadFlow()).toEqual(existing);
		expect(h.sendUserMessage).not.toHaveBeenCalled();

		// Confirming overwrites brief, clears prd/tasks, and invalidates approval
		h.confirm.mockResolvedValueOnce(true);
		await h.run("grill", "Different topic");
		expect(h.loadFlow()).toEqual({
			mode: "guided",
			brief: "Different topic",
			prd: "",
			tasks: [],
			approved: false,
			archived: false,
		});
		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
	});

	it("reports status without triggering a turn", async () => {
		const h = createHarness();
		h.saveFlow(sampleFlow());
		await h.run("grill", "status");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("Build Lyra planning commands"), "info");
	});
});

describe("/prd", () => {
	it("sends a contextual PRD prompt with required sections and user-controlled persistence", async () => {
		const h = createHarness();
		h.saveFlow({
			mode: "guided",
			brief: "Lyra planning flow",
			prd: "",
			tasks: [],
			approved: false,
			archived: false,
		});

		await h.run("prd", "Keep CLI surface minimal");
		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		const prompt = h.sendUserMessage.mock.calls[0][0] as string;
		expect(prompt).toContain("Lyra planning flow");
		expect(prompt).toContain("Keep CLI surface minimal");
		expect(prompt).toMatch(/Scoped Decisions/i);
		expect(prompt).toMatch(/Rejections/i);
		expect(prompt).toMatch(/Interfaces/i);
		expect(prompt).toMatch(/Acceptance Criteria/i);
		expect(prompt).toMatch(/QA/i);
		expect(prompt).toContain("/prd set <text>");
		expect(prompt).toMatch(/do not create remote issues/i);
	});

	it("warns when /prd is called without active brief, PRD, or notes", async () => {
		const h = createHarness();
		await h.run("prd", "");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("/prd set <text>"), "warning");
	});

	it("persists /prd set <text> cleanly on first write and guards overwrites + invalidates approval", async () => {
		const h = createHarness();
		h.saveFlow({
			mode: "guided",
			brief: "My brief",
			prd: "",
			tasks: [],
			approved: false,
			archived: false,
		});

		// Empty payload rejected
		await h.run("prd", "set   ");
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("Provide PRD text"), "warning");
		expect(h.loadFlow().prd).toBe("");

		// First PRD save does not require overwrite confirmation
		await h.run("prd", "set Line 1\nLine 2");
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.loadFlow()).toEqual({
			mode: "guided",
			brief: "My brief",
			prd: "Line 1\nLine 2",
			tasks: [],
			approved: false,
			archived: false,
		});

		// Mark approved, then attempt overwrite
		h.saveFlow({ ...h.loadFlow(), approved: true });
		h.confirm.mockResolvedValueOnce(false);
		await h.run("prd", "set Revised PRD");
		expect(h.loadFlow().prd).toBe("Line 1\nLine 2");
		expect(h.loadFlow().approved).toBe(true);

		h.confirm.mockResolvedValueOnce(true);
		await h.run("prd", "set Revised PRD");
		expect(h.loadFlow().prd).toBe("Revised PRD");
		expect(h.loadFlow().approved).toBe(false);
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("approval invalidated"), "info");
	});

	it("reports /prd status and handles save validation errors", async () => {
		const h = createHarness();
		await h.run("prd", `set ${"x".repeat(128_001)}`);
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("Failed to save workflow state"), "warning");
		expect(h.loadFlow().prd).toBe("");

		h.saveFlow(sampleFlow({ prd: "Compact PRD" }));
		await h.run("prd", "show");
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("Compact PRD"), "info");
	});
});

describe("/slice", () => {
	it("sends a contextual vertical slice prompt with demoable slices, blockers, and exact JSON format", async () => {
		const h = createHarness();
		h.saveFlow({
			mode: "guided",
			brief: "Lyra planning",
			prd: "Build /grill, /prd, /slice",
			tasks: [],
			approved: false,
			archived: false,
		});

		await h.run("slice", "Prefer two slices");
		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		const prompt = h.sendUserMessage.mock.calls[0][0] as string;
		expect(prompt).toContain("Build /grill, /prd, /slice");
		expect(prompt).toContain("Prefer two slices");
		expect(prompt).toMatch(/independently demoable end-to-end vertical slices/i);
		expect(prompt).toMatch(/blockers/i);
		expect(prompt).toContain(
			"id, title, criteria: string[], dependsOn: string[], areas: string[], mode: 'afk' | 'human'",
		);
		expect(prompt).toContain("/slice set <JSON array>");
		expect(prompt).toMatch(/do not create remote issues/i);
	});

	it("shows exact input format on invalid /slice set JSON and refuses to save", async () => {
		const h = createHarness();
		await h.run("slice", "set");
		expect(h.notify).toHaveBeenLastCalledWith(
			expect.stringContaining(
				"id, title, criteria: string[], dependsOn: string[], areas: string[], mode: 'afk' | 'human'",
			),
			"warning",
		);

		await h.run("slice", "set not-json");
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("Malformed task JSON"), "warning");
		expect(h.notify).toHaveBeenLastCalledWith(
			expect.stringContaining(
				"id, title, criteria: string[], dependsOn: string[], areas: string[], mode: 'afk' | 'human'",
			),
			"warning",
		);
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.loadFlow().tasks).toEqual([]);
	});

	it("persists valid /slice set JSON, guards destructive overwrites, and invalidates approval", async () => {
		const h = createHarness();
		h.saveFlow({
			mode: "guided",
			brief: "Brief",
			prd: "PRD",
			tasks: [],
			approved: false,
			archived: false,
		});

		const draftJson = JSON.stringify(
			[
				{
					id: "s1",
					title: "Core persistence",
					criteria: ["State loads and saves"],
					dependsOn: [],
					areas: ["src/flow/state.ts"],
					mode: "afk",
				},
				{
					id: "s2",
					title: "Human review gate",
					criteria: ["User confirms destructive edits"],
					dependsOn: ["s1"],
					areas: ["src/flow/planning.ts"],
					mode: "human",
				},
			],
			null,
			2,
		);

		// First write needs no overwrite confirmation
		await h.run("slice", `set ${draftJson}`);
		expect(h.confirm).not.toHaveBeenCalled();
		const saved = h.loadFlow();
		expect(saved.approved).toBe(false);
		expect(saved.tasks).toHaveLength(2);
		expect(saved.tasks[0]).toMatchObject({ id: "s1", mode: "afk", status: "todo", evidence: [] });
		expect(saved.tasks[1]).toMatchObject({ id: "s2", dependsOn: ["s1"], mode: "human", status: "todo" });

		// Approve then overwrite: requires confirm and invalidates approval
		h.saveFlow({ ...saved, approved: true });
		const replacement = JSON.stringify([
			{
				id: "s3",
				title: "Single tracer bullet",
				criteria: ["End-to-end demo passes"],
				dependsOn: [],
				areas: ["src/flow/planning.ts"],
				mode: "afk",
			},
		]);

		h.confirm.mockResolvedValueOnce(false);
		await h.run("slice", `set ${replacement}`);
		expect(h.loadFlow().tasks.map((t) => t.id)).toEqual(["s1", "s2"]);
		expect(h.loadFlow().approved).toBe(true);

		h.confirm.mockResolvedValueOnce(true);
		await h.run("slice", `set ${replacement}`);
		expect(h.loadFlow().tasks.map((t) => t.id)).toEqual(["s3"]);
		expect(h.loadFlow().approved).toBe(false);
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("approval invalidated"), "info");
	});

	it("reports /slice status", async () => {
		const h = createHarness();
		h.saveFlow(sampleFlow());
		await h.run("slice", "status");
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("slice-1 [afk/todo]"), "info");
	});
});

describe("running work guards", () => {
	it("blocks planning commands when the session is not idle or has pending messages", async () => {
		const h = createHarness({ idle: false });
		await h.run("grill", "New topic");
		await h.run("prd", "set New PRD");
		await h.run("slice", 'set [{"id":"s1","title":"T","criteria":["c"],"dependsOn":[],"areas":["a"],"mode":"afk"}]');
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.loadFlow().brief).toBe("");
		expect(h.loadFlow().prd).toBe("");
		expect(h.loadFlow().tasks).toEqual([]);

		h.setIdle(true);
		h.setPendingMessages(true);
		await h.run("grill", "New topic");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("pending messages"), "warning");
	});

	it("blocks planning commands when an active task is running", async () => {
		const h = createHarness();
		h.saveFlow(sampleFlow({ tasks: [sampleTask({ id: "t-run", status: "running" })] }));

		await h.run("grill", "Overwrite topic");
		await h.run("prd", "set Overwrite PRD");
		await h.run("slice", 'set [{"id":"s1","title":"T","criteria":["c"],"dependsOn":[],"areas":["a"],"mode":"afk"}]');
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("t-run"), "warning");
	});

	it("re-checks running work and abort signal after overwrite confirmation", async () => {
		const controller = new AbortController();
		const h = createHarness({ signal: controller.signal });
		h.saveFlow(sampleFlow());

		h.confirm.mockImplementationOnce(async () => {
			h.setIdle(false);
			return true;
		});
		await h.run("prd", "set Race PRD");
		expect(h.loadFlow().prd).toBe("Scoped PRD content");
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("active turn"), "warning");

		h.setIdle(true);
		h.confirm.mockImplementationOnce(async () => {
			controller.abort();
			return true;
		});
		await h.run("prd", "set Aborted PRD");
		expect(h.loadFlow().prd).toBe("Scoped PRD content");
	});
});

describe("archived plans excluded", () => {
	it("excludes archived brief, PRD, tasks, approval, and running task statuses from new planning", async () => {
		const h = createHarness();
		h.saveFlow(
			sampleFlow({
				brief: "Old archived brief",
				prd: "Old archived PRD",
				tasks: [sampleTask({ id: "old-running", status: "running" })],
				approved: true,
				archived: true,
			}),
		);

		// Status commands report archived exclusion
		await h.run("grill", "status");
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("archived and excluded"), "info");
		await h.run("prd", "status");
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("archived and excluded"), "info");
		await h.run("slice", "status");
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("archived and excluded"), "info");

		// Bare /prd and /slice do not leak archived brief or PRD
		await h.run("prd", "");
		await h.run("slice", "");
		expect(h.sendUserMessage).not.toHaveBeenCalled();

		// Starting fresh /grill does not prompt for overwrite and is not blocked by archived running task
		await h.run("grill", "Fresh topic");
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.loadFlow()).toEqual({
			mode: "guided",
			brief: "Fresh topic",
			prd: "",
			tasks: [],
			approved: false,
			archived: false,
		});
		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		expect(h.sendUserMessage.mock.calls[0][0] as string).not.toContain("Old archived");
	});

	it("starts a clean unarchived flow when /prd set or /slice set runs over an archived plan", async () => {
		const h = createHarness();
		h.saveFlow(
			sampleFlow({
				brief: "Archived brief",
				prd: "Archived PRD",
				tasks: [sampleTask({ id: "archived-task" })],
				approved: true,
				archived: true,
			}),
		);

		await h.run("prd", "set Brand new PRD");
		expect(h.confirm).not.toHaveBeenCalled();
		expect(h.loadFlow()).toEqual({
			mode: "guided",
			brief: "",
			prd: "Brand new PRD",
			tasks: [],
			approved: false,
			archived: false,
		});
	});
});
