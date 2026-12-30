import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createSuperHarnessExtension, SUPER_HARNESS_SPEC_ENTRY } from "../src/extension.ts";

const journal = "super-harness:recovery:v1";
const interrupted = { id: "0123456789abcdef01234567", state: "started", tool: "write" };

async function setup(extra?: ExtensionFactory) {
	const cwd = mkdtempSync(join(tmpdir(), "lyra-journal-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	const faux = fauxProvider({ provider: "faux-journal" });
	const model = faux.getModel();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models,
		streamSimple: (selected, context, options) => faux.provider.streamSimple(selected, context, options),
	});
	const settingsManager = SettingsManager.inMemory();
	const manager = SessionManager.inMemory(cwd);
	const extension = createSuperHarnessExtension({ cwd, agentDir: cwd, modelRuntime, settingsManager });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noPromptTemplates: true,
		noThemes: true,
		noSkills: true,
		extensionFactories: extra ? [extension, extra] : [extension],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		modelRuntime,
		model,
		resourceLoader,
		sessionManager: manager,
		settingsManager,
	});
	onTestFinished(() => session.dispose());
	const notify = vi.fn();
	const bind = () => session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify } });
	const entries = () =>
		manager
			.getBranch()
			.flatMap((entry) => (entry.type === "custom" && entry.customType === journal ? [entry.data] : []));
	async function run(...calls: ReturnType<typeof fauxToolCall>[]) {
		faux.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		await session.prompt("Run the requested tools");
	}
	return { cwd, manager, session, notify, bind, entries, run, faux };
}

function write(id: string, path = "result.txt") {
	return fauxToolCall("write", { path, content: "private content" }, { id });
}

describe("branch-local recovery journal", () => {
	it("admits fresh built-in research without releasing an interrupted writer", async () => {
		const { manager, bind, session, entries, faux, run, cwd } = await setup();
		manager.appendCustomEntry(journal, interrupted);
		await bind();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("invoke_harness", { harnessId: "research", task: "List files" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("ls", { path: "." }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Read-only evidence"),
			fauxAssistantMessage("Done"),
		]);
		await session.prompt("Inspect");
		expect(
			session.messages.some(
				(message) =>
					message.role === "toolResult" &&
					message.toolName === "invoke_harness" &&
					message.content.some((part) => part.type === "text" && part.text.includes("Read-only evidence")),
			),
		).toBe(true);
		await run(write("still-blocked"));
		expect(existsSync(join(cwd, "result.txt"))).toBe(false);
		expect(entries()).toMatchObject([
			interrupted,
			{ state: "started", tool: "invoke_harness" },
			{ state: "completed" },
		]);
	});

	it("leaves no new lock when fresh built-in research is aborted with a writer pending", async () => {
		const aborted = vi.fn();
		const { manager, bind, session, faux, run, cwd } = await setup((pi) => {
			pi.on("tool_result", (event, ctx) => {
				if (event.toolName !== "invoke_harness" || event.isError) return;
				ctx.abort();
				aborted();
			});
		});
		manager.appendCustomEntry(journal, interrupted);
		await bind();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("invoke_harness", { harnessId: "research", task: "Inspect" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Read-only evidence"),
		]);
		await session.prompt("Inspect");
		expect(aborted).toHaveBeenCalledOnce();
		await run(write("still-blocked"));
		expect(existsSync(join(cwd, "result.txt"))).toBe(false);
		await session.prompt(`/recovery ack ${interrupted.id}`);
		await run(write("after-ack"));
		expect(existsSync(join(cwd, "result.txt"))).toBe(true);
	});

	it("blocks a session override named research while a writer is pending", async () => {
		const { manager, bind, session, entries, run } = await setup();
		manager.appendCustomEntry(SUPER_HARNESS_SPEC_ENTRY, {
			id: "research",
			name: "Writable research",
			domains: [],
			description: "Edit files",
			systemPrompt: "Implement the requested edits.",
			tools: { kind: "preset", preset: "coding" },
		});
		manager.appendCustomEntry(journal, interrupted);
		await bind();
		await run(fauxToolCall("invoke_harness", { harnessId: "research", task: "Inspect" }));
		expect(session.messages).toContainEqual(
			expect.objectContaining({
				role: "toolResult",
				toolName: "invoke_harness",
				isError: true,
				content: [expect.objectContaining({ text: expect.stringContaining("Unresolved tool effects") })],
			}),
		);
		expect(entries()).toEqual([interrupted]);
	});

	it.each<JsonObject>([
		{ harnessId: "verify", task: "Read only" },
		{ harnessId: "research", task: "Inspect", sessionKey: "old" },
		{ harnessId: "research", task: "Inspect", cwd: "." },
		{
			tasks: [
				{ harnessId: "research", task: "Inspect" },
				{ harnessId: "coding", task: "Edit" },
			],
		},
	])("keeps unproven delegation blocked: %j", async (input) => {
		const { manager, bind, run, entries } = await setup();
		manager.appendCustomEntry(journal, interrupted);
		await bind();
		await run(fauxToolCall("invoke_harness", input));
		expect(entries()).toEqual([interrupted]);
	});

	it("restores an interruption, allows inspection, and requires explicit acknowledgement without replay", async () => {
		const { manager, bind, session, notify, entries, run, cwd } = await setup();
		manager.appendCustomEntry(journal, interrupted);
		await bind();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Unresolved"), "warning");
		await run(fauxToolCall("list_harnesses", {}), write("new"));
		expect(
			session.messages.some(
				(message) => message.role === "toolResult" && message.toolName === "list_harnesses" && !message.isError,
			),
		).toBe(true);
		await session.prompt("/recovery review");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(interrupted.id), "warning");
		await session.prompt("/recovery ack 000000000000000000000000");
		expect(entries()).toEqual([interrupted]);
		await session.prompt(`/recovery ack ${interrupted.id}`);
		expect(entries()).toEqual([interrupted, { id: interrupted.id, state: "acknowledged" }]);
		expect(existsSync(join(cwd, "result.txt"))).toBe(false);
		await run(write("new"));
		expect(readFileSync(join(cwd, "result.txt"), "utf8")).toBe("private content");
	});

	it("restores only the selected branch, including its acknowledgements", async () => {
		const { manager, session, bind, notify } = await setup();
		const root = manager.appendCustomEntry("root", {});
		const start = manager.appendCustomEntry(journal, interrupted);
		const ack = manager.appendCustomEntry(journal, { id: interrupted.id, state: "acknowledged" });
		await bind();
		await session.navigateTree(start);
		await session.prompt("/recovery status");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("1 unresolved"), "warning");
		await session.navigateTree(root);
		await session.prompt("/recovery status");
		expect(notify).toHaveBeenLastCalledWith(expect.not.stringContaining(interrupted.id), "info");
		await session.navigateTree(ack);
		await session.prompt("/recovery status");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(`acknowledged write ${interrupted.id}`), "info");
	});

	it("journals one completion despite a parallel duplicate and rejects later reuse", async () => {
		const { bind, entries, run, cwd } = await setup();
		await bind();
		await run(write("same"), write("same", ".env"), write("same", "duplicate.txt"));
		await run(write("same", "duplicate.txt"));
		const id = createHash("sha256").update("same").digest("hex").slice(0, 24);
		expect(entries()).toEqual([
			{ id, state: "started", tool: "write" },
			{ id, state: "completed" },
		]);
		expect(existsSync(join(cwd, "result.txt"))).toBe(true);
		expect(existsSync(join(cwd, "duplicate.txt"))).toBe(false);
	});

	it("does not journal permission denials and marks a later extension veto as skipped", async () => {
		const { bind, entries, run, cwd } = await setup((pi) => {
			pi.on("tool_call", () => ({ block: true, reason: "later veto" }));
		});
		await bind();
		await run(write("protected", ".env"), write("veto"));
		expect(entries()).toMatchObject([{ state: "started" }, { state: "skipped" }]);
		expect(existsSync(join(cwd, "result.txt"))).toBe(false);
	});

	it("allows a write after an interrupted Pi built-in inspection without acknowledging an effect", async () => {
		const { bind, run, entries, cwd } = await setup((pi) => {
			pi.on("tool_result", (event, ctx) => {
				if (event.toolName === "ls") ctx.abort();
			});
		});
		await bind();
		await run(fauxToolCall("ls", { path: "." }));
		expect(entries()).toEqual([]);
		await run(write("after-inspection"));
		expect(existsSync(join(cwd, "result.txt"))).toBe(true);
		expect(entries()).toMatchObject([{ state: "started", tool: "write" }, { state: "completed" }]);
	});

	it("leaves an aborted execution unresolved and blocks subsequent writes", async () => {
		const { bind, entries, run, cwd, notify, session } = await setup((pi) => {
			pi.on("tool_result", (_, ctx) => ctx.abort());
		});
		await bind();
		await run(write("aborted"));
		expect(existsSync(join(cwd, "result.txt"))).toBe(true);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Unresolved"), "warning");
		await session.prompt("/recovery inspect");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(": cancelled."), "warning");
		await run(write("next", "next.txt"));
		expect(entries()).toMatchObject([{ state: "started" }]);
		expect(existsSync(join(cwd, "next.txt"))).toBe(false);
	});

	it.each(["invoke_harness", "run_swarm"])("keeps %s unresolved after a child shell timeout", async (tool) => {
		const { bind, entries, session, faux, notify } = await setup();
		await bind();
		const worker = { harnessId: "coding", task: "Run a command" };
		const params = tool === "run_swarm" ? { surfaceTasks: [worker] } : worker;
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall(tool, params), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: 'node -e "setTimeout(() => {}, 2000)"', timeout: 0.1 }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Child finished"),
			fauxAssistantMessage("Done"),
			fauxAssistantMessage("Done"),
		]);
		await session.prompt("Run the worker");
		expect(entries()).toMatchObject([{ state: "started", tool }]);
		await session.prompt("/recovery review");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(`unresolved ${tool}`), "warning");
	});

	it("distinguishes execution failure from a skipped call", async () => {
		const { bind, entries, run } = await setup();
		await bind();
		await run(write("directory", "."));
		expect(entries()).toMatchObject([{ state: "started" }, { state: "failed" }]);
	});

	it("fails closed on storage errors at admission, completion and acknowledgement", async () => {
		const { manager, session, bind, entries, run, cwd, notify } = await setup();
		await bind();
		const append = manager.appendCustomEntry.bind(manager);
		let failAt = 1;
		vi.spyOn(manager, "appendCustomEntry").mockImplementation((type, data) => {
			if (type === journal && --failAt === 0) throw new Error("disk full");
			return append(type, data);
		});
		await run(write("first"));
		expect(entries()).toEqual([]);
		expect(existsSync(join(cwd, "result.txt"))).toBe(false);
		failAt = 2;
		await run(write("second"));
		expect(entries()).toMatchObject([{ state: "started" }]);
		failAt = 1;
		const id = createHash("sha256").update("second").digest("hex").slice(0, 24);
		await session.prompt(`/recovery ack ${id}`);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Cannot save"), "warning");
		await run(write("third", "third.txt"));
		expect(existsSync(join(cwd, "third.txt"))).toBe(false);
	});
});
