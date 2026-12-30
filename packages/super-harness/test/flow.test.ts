import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { withLyraCommandMenu } from "../src/command-menu.ts";
import { createSuperHarnessExtension } from "../src/extension.ts";
import { type RegisterFlowOptions, recommendWorkflowMode, registerFlow } from "../src/flow/index.ts";
import { type Flow, load, save, type Task } from "../src/flow/state.ts";

type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];

const WORKFLOW_COMMANDS = [
	"workflow",
	"grill",
	"prd",
	"slice",
	"board",
	"tdd",
	"qa",
	"architect",
	"nightshift",
] as const;

function makeTask(overrides: Partial<Task> = {}): Task {
	return {
		id: "slice-1",
		title: "Implement vertical slice",
		criteria: ["Targeted tests pass"],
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
		mode: "direct",
		brief: "",
		prd: "",
		tasks: [],
		approved: false,
		archived: false,
		...overrides,
	};
}

function createFlowHarness(options: { flowOptions?: RegisterFlowOptions; hasUI?: boolean } = {}) {
	const sessionManager = SessionManager.inMemory("/tmp/lyra-flow-integration-test");
	const commands = new Map<string, CommandHandler>();
	const duplicates: string[] = [];
	const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();
	const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);

	const pi = {
		registerCommand(name: string, def: { handler: CommandHandler }) {
			if (commands.has(name)) duplicates.push(name);
			commands.set(name, def.handler);
		},
		appendEntry(customType: string, data?: unknown) {
			sessionManager.appendCustomEntry(customType, data);
		},
		sendUserMessage,
	} as unknown as ExtensionAPI;

	registerFlow(pi, options.flowOptions);

	let idle = true;
	let pendingMessages = false;
	const ctx = {
		cwd: "/tmp/lyra-flow-integration-test",
		hasUI: options.hasUI ?? true,
		sessionManager,
		isIdle: () => idle,
		hasPendingMessages: () => pendingMessages,
		ui: { notify, confirm },
	} as unknown as ExtensionCommandContext;

	return {
		pi,
		ctx,
		commands,
		duplicates,
		sendUserMessage,
		notify,
		confirm,
		setIdle(value: boolean) {
			idle = value;
		},
		setPendingMessages(value: boolean) {
			pendingMessages = value;
		},
		async run(name: string, args = "") {
			const handler = commands.get(name);
			if (!handler) throw new Error(`Command /${name} not registered`);
			await handler(args, ctx);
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

function createExtensionHarness() {
	const sessionManager = SessionManager.inMemory("/tmp/lyra-ext-flow-test");
	const commands = new Map<string, CommandHandler>();
	const duplicates: string[] = [];
	const sendUserMessage = vi.fn<ExtensionAPI["sendUserMessage"]>();
	const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);
	const setStatus = vi.fn();

	const pi = {
		on() {},
		registerTool() {},
		registerProvider() {},
		registerShortcut() {},
		registerCommand(name: string, def: { handler: CommandHandler }) {
			if (commands.has(name)) duplicates.push(name);
			commands.set(name, def.handler);
		},
		appendEntry(customType: string, data?: unknown) {
			sessionManager.appendCustomEntry(customType, data);
		},
		sendUserMessage,
		getActiveTools: () => ["read", "edit", "write", "bash", "invoke_harness"],
		getThinkingLevel: () => "medium" as const,
		setThinkingLevel() {},
		events: { on() {}, emit() {} },
	} as unknown as ExtensionAPI;

	createSuperHarnessExtension()(pi);

	const defaultModel = {
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 8192,
	};
	const ctx = {
		cwd: "/tmp/lyra-ext-flow-test",
		mode: "tui",
		hasUI: true,
		sessionManager,
		model: defaultModel,
		scopedModels: [],
		modelRegistry: { getAll: () => [defaultModel], getAvailable: () => [defaultModel] },
		isIdle: () => true,
		hasPendingMessages: () => false,
		ui: { notify, confirm, setStatus },
	} as unknown as ExtensionCommandContext;

	return {
		pi,
		ctx,
		commands,
		duplicates,
		sendUserMessage,
		notify,
		confirm,
		async run(name: string, args = "") {
			const handler = commands.get(name);
			if (!handler) throw new Error(`Command /${name} not registered`);
			await handler(args, ctx);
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

describe("Lyra Engineering Workflow integration", () => {
	it("registers all workflow commands in the extension with zero collisions", () => {
		const h = createExtensionHarness();

		expect(h.duplicates).toEqual([]);
		for (const name of WORKFLOW_COMMANDS) {
			expect(h.commands.has(name), `expected /${name} to be registered`).toBe(true);
		}
		// Existing /architecture (static analysis) and new /architect (deep module investigation) coexist cleanly.
		expect(h.commands.has("architecture")).toBe(true);
		expect(h.commands.has("architect")).toBe(true);
	});

	it("defaults to direct mode, reports status and risk guidance, and grants no auto authority", async () => {
		const h = createFlowHarness();

		await h.run("workflow");
		const [statusText, statusLevel] = h.lastNotice();
		expect(statusLevel).toBe("info");
		expect(statusText).toContain("mode: direct");
		expect(statusText).toContain("no auto authority");
		expect(statusText).toContain("Mandatory rules");
		expect(statusText).toContain("Recommendation (advisory only");
		expect(h.sendUserMessage).not.toHaveBeenCalled();

		await h.run("workflow", "recommend refactor authentication token schema");
		const [recText, recLevel] = h.lastNotice();
		expect(recLevel).toBe("info");
		expect(recText).toContain("Recommended mode: guided [risk: high]");
		expect(recText).toContain('current mode remains "direct"');
		expect(h.loadFlow().mode).toBe("direct");
		expect(h.loadFlow().approved).toBe(false);
		expect(h.sendUserMessage).not.toHaveBeenCalled();
	});

	it("persists opt-in mode transitions without auto-approving or dispatching execution", async () => {
		const h = createFlowHarness();
		h.saveFlow(
			makeFlow({
				mode: "direct",
				brief: "Build workflow",
				prd: "Scoped PRD",
				tasks: [makeTask({ id: "t1" }), makeTask({ id: "t2", areas: ["src/b.ts"] })],
				approved: false,
			}),
		);

		await h.run("workflow", "guided");
		expect(h.loadFlow().mode).toBe("guided");
		expect(h.loadFlow().approved).toBe(false);
		expect(h.loadFlow().brief).toBe("Build workflow");
		expect(h.lastNotice()[0]).toContain("grants no automatic execution authority");
		expect(h.sendUserMessage).not.toHaveBeenCalled();

		await h.run("workflow", "autonomous");
		expect(h.loadFlow().mode).toBe("autonomous");
		expect(h.loadFlow().approved).toBe(false);
		expect(h.sendUserMessage).not.toHaveBeenCalled();

		await h.run("workflow", "direct");
		expect(h.loadFlow().mode).toBe("direct");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
	});

	it("blocks mode switching while session is busy or a task is running", async () => {
		const h = createFlowHarness();
		h.setIdle(false);
		await h.run("workflow", "guided");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.loadFlow().mode).toBe("direct");

		h.setIdle(true);
		h.saveFlow(makeFlow({ mode: "autonomous", tasks: [makeTask({ id: "t1", status: "running" })], approved: true }));
		await h.run("workflow", "direct");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("t1");
		expect(h.loadFlow().mode).toBe("autonomous");
	});

	it("computes risk-based recommendations across direct, guided, and autonomous scenarios", () => {
		expect(recommendWorkflowMode(makeFlow(), "fix typo in comment")).toMatchObject({
			mode: "direct",
			risk: "low",
		});
		expect(recommendWorkflowMode(makeFlow(), "add new API endpoint for export")).toMatchObject({
			mode: "guided",
			risk: "medium",
		});
		expect(recommendWorkflowMode(makeFlow(), "database migration and auth refactor")).toMatchObject({
			mode: "guided",
			risk: "high",
		});

		const unapprovedMulti = makeFlow({
			brief: "Multi-slice",
			prd: "PRD",
			tasks: [makeTask({ id: "t1", areas: ["src/a.ts"] }), makeTask({ id: "t2", areas: ["src/b.ts"] })],
			approved: false,
		});
		expect(recommendWorkflowMode(unapprovedMulti)).toMatchObject({ mode: "guided", risk: "medium" });

		const approvedMulti = { ...unapprovedMulti, approved: true };
		expect(recommendWorkflowMode(approvedMulti)).toMatchObject({ mode: "autonomous", risk: "medium" });
	});

	it("connects /workflow, /grill, /prd, /slice, /board, /qa, /tdd, /architect, and /nightshift end-to-end", async () => {
		const executed: string[] = [];
		const h = createFlowHarness({
			flowOptions: {
				run: async (task) => {
					executed.push(task.id);
					return { ok: true, evidence: [`verified ${task.id}: exit 0`] };
				},
			},
		});

		await h.run("workflow", "guided");
		await h.run("grill", "Add export pipeline");
		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);

		await h.run("prd", "set Scoped export pipeline PRD");
		await h.run(
			"slice",
			'set [{"id":"s1","title":"Core exporter","criteria":["Unit test passes"],"dependsOn":[],"areas":["src/export.ts"],"mode":"afk"}]',
		);
		await h.run("board", "approve");
		await h.run("qa", "checklist s1");
		expect(h.lastNotice()[0]).toContain("human acceptance");

		await h.run("workflow", "autonomous");
		await h.run("nightshift", "preview");
		expect(h.lastNotice()[0]).toContain("s1: Core exporter");
		expect(executed).toEqual([]);

		await h.run("nightshift", "run");
		expect(executed).toEqual(["s1"]);
		expect(h.loadFlow().tasks[0]?.status).toBe("review");

		await h.run("board", "accept s1 human reviewed");
		expect(h.loadFlow().tasks[0]?.status).toBe("done");
	});

	it("fails closed in extension /nightshift when no real sandbox is configured and respects /parallel limit", async () => {
		const h = createExtensionHarness();
		h.saveFlow(
			makeFlow({
				mode: "autonomous",
				brief: "Batch work",
				prd: "PRD",
				approved: true,
				tasks: [
					makeTask({ id: "s1", areas: ["src/a.ts"] }),
					makeTask({ id: "s2", areas: ["src/b.ts"] }),
					makeTask({ id: "s3", areas: ["src/c.ts"] }),
				],
			}),
		);

		await h.run("parallel", "limit 2");
		await h.run("nightshift", "preview 3");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("exceeds session policy limit of 2");

		// Confirming a real run without a configured sandbox must fail closed to blocked, never fake execution.
		await h.run("nightshift", "run 1");
		const task = h.loadFlow().tasks.find((t) => t.id === "s1");
		expect(task?.status).toBe("blocked");
		expect(task?.evidence.some((line) => line.includes("sandbox"))).toBe(true);
	});

	it("shows help and rejects invalid /workflow arguments cleanly", async () => {
		const h = createFlowHarness();

		await h.run("workflow", "help");
		const [helpText, helpLevel] = h.lastNotice();
		expect(helpLevel).toBe("info");
		for (const cmd of WORKFLOW_COMMANDS) {
			expect(helpText).toContain(`/${cmd}`);
		}

		await h.run("workflow", "turbo");
		expect(h.lastNotice()[1]).toBe("warning");
		expect(h.lastNotice()[0]).toContain("Unknown /workflow argument");
	});

	it("places all workflow commands in Agents & Workflows in the Lyra command menu", async () => {
		const items = WORKFLOW_COMMANDS.map((value) => ({ value, label: value, description: "raw" }));
		const provider = withLyraCommandMenu({
			triggerCharacters: ["/"],
			applyCompletion: () => ({ lines: [], cursorLine: 0, cursorCol: 0 }),
			getSuggestions: vi.fn().mockResolvedValue({ prefix: "/", items }),
		});

		const result = await provider.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });
		if (!result) throw new Error("Expected command suggestions");
		expect(result.items.map((item) => item.value)).toEqual([...WORKFLOW_COMMANDS]);
		for (const item of result.items) {
			expect(item).toMatchObject({ group: expect.stringContaining("Agents & Workflows") });
		}
	});
});
