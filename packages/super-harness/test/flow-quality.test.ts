import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerQuality } from "../src/flow/quality.ts";
import { type Flow, save, type Task } from "../src/flow/state.ts";

type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];

function createHarness(options: { cwd?: string; hasUI?: boolean; idle?: boolean; pendingMessages?: boolean } = {}) {
	const cwd = options.cwd ?? "/tmp/lyra-quality-test";
	const sessionManager = SessionManager.inMemory(cwd);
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

	registerQuality(pi);

	let idle = options.idle ?? true;
	let pendingMessages = options.pendingMessages ?? false;
	const ctx = {
		cwd,
		hasUI: options.hasUI ?? true,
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
		run(name: string, args: string) {
			const handler = commands.get(name);
			if (!handler) throw new Error(`Command /${name} not registered`);
			return handler(args, ctx);
		},
		saveFlow(flow: Flow) {
			save(pi, flow);
		},
	};
}

function sampleTask(overrides: Partial<Task> = {}): Task {
	return {
		id: "slice-1",
		title: "Implement parser error recovery",
		criteria: ["Invalid tokens produce structured errors", "Valid tokens remain unchanged"],
		dependsOn: [],
		areas: ["packages/super-harness/src/flow/quality.ts"],
		mode: "afk",
		status: "review",
		evidence: ["vitest test/parser.test.ts: exit 0"],
		...overrides,
	};
}

function sampleFlow(overrides: Partial<Flow> = {}): Flow {
	return {
		mode: "guided",
		brief: "Ship Lyra quality commands",
		prd: "Scoped quality workflow PRD",
		tasks: [sampleTask()],
		approved: true,
		archived: false,
		...overrides,
	};
}

describe("registerQuality", () => {
	it("registers /tdd, /qa, and /architect commands", () => {
		const { commands } = createHarness();
		expect([...commands.keys()].sort()).toEqual(["architect", "qa", "tdd"]);
	});
});

describe("/tdd", () => {
	it("sends behavioral red (expected failure) -> green -> refactor instructions with observed proof", async () => {
		const h = createHarness();
		await h.run("tdd", "src/parser.ts handle unterminated strings");

		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		const prompt = h.sendUserMessage.mock.calls[0][0] as string;
		expect(prompt).toContain("src/parser.ts handle unterminated strings");
		expect(prompt).toMatch(/behavioral/i);
		expect(prompt).toMatch(/red \(expected failure\)/i);
		expect(prompt).toMatch(/green/i);
		expect(prompt).toMatch(/refactor/i);
		expect(prompt).toMatch(/observed proof/i);
		expect(prompt).toMatch(/unverified/i);
		expect(prompt).toMatch(/do not run git commit/i);
		expect(prompt).toMatch(/invoke AGY/i);
	});

	it("attaches optional task context by task ID including criteria, evidence, and status", async () => {
		const h = createHarness();
		h.saveFlow(sampleFlow());
		await h.run("tdd", "slice-1 cover empty input edge case");

		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		const prompt = h.sendUserMessage.mock.calls[0][0] as string;
		expect(prompt).toContain("slice-1 [review] Implement parser error recovery");
		expect(prompt).toContain("Invalid tokens produce structured errors");
		expect(prompt).toContain("vitest test/parser.test.ts: exit 0");
		expect(prompt).toContain("cover empty input edge case");
		expect(prompt).toContain("/board evidence slice-1");
	});

	it("infers the highest-priority active task on bare /tdd and warns when no target or active task exists", async () => {
		const empty = createHarness();
		await empty.run("tdd", "");
		expect(empty.sendUserMessage).not.toHaveBeenCalled();
		expect(empty.notify).toHaveBeenLastCalledWith(expect.stringContaining("/tdd <target | taskId>"), "warning");

		const h = createHarness();
		h.saveFlow(
			sampleFlow({
				tasks: [
					sampleTask({ id: "t-done", title: "Completed task", status: "done" }),
					sampleTask({ id: "t-todo", title: "Queued task", status: "todo" }),
					sampleTask({ id: "t-run", title: "Active running task", status: "running" }),
				],
			}),
		);
		await h.run("tdd", "");
		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		const prompt = h.sendUserMessage.mock.calls[0][0] as string;
		expect(prompt).toContain("t-run [running] Active running task");
	});

	it("shows usage on /tdd help without triggering a model turn", async () => {
		const h = createHarness();
		await h.run("tdd", "help");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("/tdd <target | taskId>"), "info");
	});
});

describe("/qa", () => {
	it("sends an interactive 6-level QA prompt with pass/fail/unverified evidence rules and /board feedback", async () => {
		const h = createHarness();
		h.saveFlow(sampleFlow());
		await h.run("qa", "slice-1 verify CLI error paths");

		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		const prompt = h.sendUserMessage.mock.calls[0][0] as string;
		expect(prompt).toContain("slice-1 [review] Implement parser error recovery");
		expect(prompt).toContain("Invalid tokens produce structured errors");
		expect(prompt).toContain("vitest test/parser.test.ts: exit 0");
		expect(prompt).toContain("verify CLI error paths");
		for (const level of ["lint", "types", "tests", "integration", "runtime", "human acceptance"]) {
			expect(prompt).toContain(level);
		}
		expect(prompt).toContain("`pass`");
		expect(prompt).toContain("`fail`");
		expect(prompt).toContain("`unverified`");
		expect(prompt).toMatch(/not self-attestation/i);
		expect(prompt).toContain("/board evidence slice-1");
		expect(prompt).toContain("/board qa slice-1");
		expect(prompt).toContain("/board block slice-1");
		expect(prompt).toContain("/board accept slice-1");
	});

	it("renders a deterministic 6-level checklist report without triggering a model turn", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "lyra-qa-test-"));
		try {
			writeFileSync(
				join(tempDir, "package.json"),
				JSON.stringify({
					name: "qa-fixture",
					scripts: {
						lint: "biome check .",
						typecheck: "tsc --noEmit",
						test: "vitest --run",
						build: "tsc -p tsconfig.json",
					},
				}),
			);
			const h = createHarness({ cwd: tempDir });
			h.saveFlow(sampleFlow());

			await h.run("qa", "checklist slice-1");
			expect(h.sendUserMessage).not.toHaveBeenCalled();
			const [report, level] = h.notify.mock.calls.at(-1) ?? [];
			expect(level).toBe("info");
			expect(report).toContain("slice-1 [review] Implement parser error recovery");
			expect(report).toContain("[unverified] lint:");
			expect(report).toContain("npm run lint");
			expect(report).toContain("[unverified] types:");
			expect(report).toContain("npm run typecheck");
			expect(report).toContain("[unverified] tests:");
			expect(report).toContain("npm test");
			expect(report).toContain("[unverified] integration:");
			expect(report).toContain("npm run build");
			expect(report).toContain("[unverified] runtime:");
			expect(report).toContain("[unverified] human acceptance:");
			expect(report).toContain("no self-attestation");
			expect(report).toContain("/board evidence slice-1");
			expect(report).toContain("/board qa slice-1");
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("warns when /qa checklist references an unknown task ID and shows help without a model turn", async () => {
		const h = createHarness();
		h.saveFlow(sampleFlow());
		await h.run("qa", "checklist missing-id");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining('Task "missing-id" not found'), "warning");

		await h.run("qa", "help");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("human acceptance"), "info");
	});
});

describe("/architect", () => {
	it("sends a targeted read-only deep module investigation prompt with dependency and coverage evidence", async () => {
		const h = createHarness();
		await h.run("architect", "packages/super-harness/src/flow/board.ts evaluate coupling");

		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		const prompt = h.sendUserMessage.mock.calls[0][0] as string;
		expect(prompt).toContain("packages/super-harness/src/flow/board.ts evaluate coupling");
		expect(prompt).toMatch(/deep module investigation/i);
		expect(prompt).toMatch(/dependency evidence/i);
		expect(prompt).toMatch(/coverage evidence/i);
		expect(prompt).toMatch(/recommendations/i);
		expect(prompt).toMatch(/NO automatic edits/i);
		expect(prompt).toMatch(/do not edit, create, or delete any files/i);
		expect(prompt).toMatch(/invoke AGY/i);
	});

	it("uses optional task context by ID or active task inference and warns when untargeted", async () => {
		const empty = createHarness();
		await empty.run("architect", "");
		expect(empty.sendUserMessage).not.toHaveBeenCalled();
		expect(empty.notify).toHaveBeenLastCalledWith(
			expect.stringContaining("/architect <module/area | taskId>"),
			"warning",
		);

		const h = createHarness();
		h.saveFlow(sampleFlow());
		await h.run("architect", "slice-1 check boundary cohesion");
		expect(h.sendUserMessage).toHaveBeenCalledTimes(1);
		const prompt = h.sendUserMessage.mock.calls[0][0] as string;
		expect(prompt).toContain("slice-1 [review] Implement parser error recovery");
		expect(prompt).toContain("Invalid tokens produce structured errors");
		expect(prompt).toContain("vitest test/parser.test.ts: exit 0");
		expect(prompt).toContain("check boundary cohesion");
	});

	it("shows usage on /architect help without triggering a model turn", async () => {
		const h = createHarness();
		await h.run("architect", "help");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("No automatic edits"), "info");
	});
});

describe("busy session guards", () => {
	it("blocks model-driven commands when not idle or with pending messages, while allowing read-only /qa checklist", async () => {
		const h = createHarness({ idle: false });
		await h.run("tdd", "target behavior");
		await h.run("qa", "verify changes");
		await h.run("architect", "src/flow/state.ts");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("active turn"), "warning");

		// Read-only checklist still works while busy
		await h.run("qa", "checklist");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("[unverified] human acceptance:"), "info");

		h.setIdle(true);
		h.setPendingMessages(true);
		await h.run("qa", "verify changes");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("pending messages"), "warning");
	});
});

describe("archived plans ignored", () => {
	it("excludes archived brief, tasks, criteria, and evidence from /tdd, /qa, and /architect", async () => {
		const h = createHarness();
		h.saveFlow(
			sampleFlow({
				brief: "Archived secret brief",
				prd: "Archived PRD",
				tasks: [
					sampleTask({
						id: "old-slice",
						title: "Archived task title",
						criteria: ["Archived criterion"],
						evidence: ["Archived evidence"],
						status: "review",
					}),
				],
				approved: true,
				archived: true,
			}),
		);

		// Bare /tdd and /architect refuse to pick up archived tasks or brief
		await h.run("tdd", "");
		await h.run("architect", "");
		expect(h.sendUserMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("archived and excluded"), "warning");

		// Explicit /qa checklist ignores archived plan and rejects archived task ID
		await h.run("qa", "checklist old-slice");
		expect(h.notify).toHaveBeenLastCalledWith(expect.stringContaining("archived and excluded"), "warning");
		await h.run("qa", "checklist");
		const checklistText = h.notify.mock.calls.at(-1)?.[0] as string;
		expect(checklistText).toContain("archived and excluded");
		expect(checklistText).not.toContain("Archived task title");
		expect(checklistText).not.toContain("Archived criterion");

		// Model-driven calls do not resolve archived task IDs or leak archived data
		await h.run("tdd", "old-slice");
		await h.run("qa", "old-slice");
		await h.run("architect", "old-slice");
		expect(h.sendUserMessage).toHaveBeenCalledTimes(3);
		for (const call of h.sendUserMessage.mock.calls) {
			const prompt = call[0] as string;
			expect(prompt).not.toContain("Archived secret brief");
			expect(prompt).not.toContain("Archived task title");
			expect(prompt).not.toContain("Archived criterion");
			expect(prompt).not.toContain("Archived evidence");
		}
	});
});
