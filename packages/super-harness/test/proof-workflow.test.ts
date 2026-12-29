// Exercise the real Pi command, approval, tool and settlement hooks without a provider or workspace writes.
import {
	existsSync,
	linkSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionFactory,
	type ExtensionUIContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createSuperHarnessExtension } from "../src/extension.ts";
import { registerProofWorkflow } from "../src/proof-workflow.ts";
import { registerRecovery } from "../src/recovery.ts";

const contract = "/contract Fix addition | sum.mjs | sum.test.mjs | Two plus one is three";
const source = "export const sum = (a,b) => a-b;";
const test = `import test from 'node:test';
import assert from 'node:assert/strict';
import { sum } from './sum.mjs';
test('addition', () => assert.equal(sum(2,1),3));`;
const failure = {
	code: 1,
	stdout: "not ok 1 - addition\n  duration_ms: 2.1\n# fail 1",
	stderr: "",
	killed: false,
	truncated: false,
};
const pass = { ...failure, code: 0, stdout: "ok 1 - addition\n# pass 1" };

function edit(oldText = "a-b", newText = "a+b", path = "sum.mjs") {
	return fauxToolCall("edit", { path, edits: [{ oldText, newText }] });
}

function calls(...tools: ReturnType<typeof fauxToolCall>[]) {
	return fauxAssistantMessage(tools, { stopReason: "toolUse" });
}

async function setup(extra?: ExtensionFactory, mode: "proof" | "lyra" | "empty" = "proof") {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "lyra-proof-")));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	const file = (path: string) => join(cwd, path);
	writeFileSync(file("sum.mjs"), source);
	writeFileSync(file("sum.test.mjs"), test);
	const faux = fauxProvider({ provider: "faux-proof" });
	const model = faux.getModel();
	const modelRuntime = await ModelRuntime.create({
		authPath: file("auth.json"),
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
	settingsManager.setProjectTrusted(true);
	const manager = SessionManager.create(cwd, file("sessions"));
	if (mode !== "empty") manager.appendMessage({ role: "user", content: "Start", timestamp: Date.now() });
	const journal = () =>
		manager
			.getBranch()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === "super-harness:recovery:v1" ? [entry.data] : [],
			);
	const allowed = vi.fn(() => true);
	const confirm = vi.fn<ExtensionUIContext["confirm"]>().mockResolvedValue(true);
	const notify = vi.fn<ExtensionUIContext["notify"]>();
	const exec = vi.fn<ExtensionAPI["exec"]>();
	const send = vi.fn<ExtensionAPI["sendMessage"]>();
	const prompts: string[] = [];
	const proof: ExtensionFactory = (pi) => {
		exec.mockImplementation(pi.exec);
		send.mockImplementation(pi.sendMessage);
		const api = { ...pi, exec, sendMessage: send };
		if (mode === "lyra") return createSuperHarnessExtension({ cwd, agentDir: cwd })(api);
		registerProofWorkflow(api, allowed, (ctx) => recovery.beginProofTest(ctx));
		const recovery = registerRecovery(api);
		pi.on("before_agent_start", (event) => {
			prompts.push(event.systemPrompt);
		});
	};
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noPromptTemplates: true,
		noThemes: true,
		noSkills: true,
		extensionFactories: extra ? [proof, extra] : [proof],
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
	const errors = vi.fn();
	if (mode === "lyra") {
		vi.stubEnv("LYRA_NO_UPDATE_CHECK", "1");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	}
	try {
		await session.bindExtensions({
			mode: "tui",
			uiContext: { ...session.extensionRunner.getUIContext(), confirm, notify },
			onError: errors,
		});
		// Flush the delayed title update before disposing the TUI context.
		if (mode === "lyra") vi.advanceTimersByTime(150);
	} finally {
		if (mode === "lyra") vi.useRealTimers();
	}
	const prompt = (message: string) => session.prompt(message);
	const last = () => notify.mock.calls.at(-1)?.[0];
	await prompt(contract);
	expect(last()).toContain("Two plus one is three");
	return {
		session,
		manager,
		journal,
		settingsManager,
		faux,
		allowed,
		confirm,
		notify,
		exec,
		send,
		file,
		cwd,
		prompts,
		prompt,
		last,
		errors,
	};
}

describe("session proof workflow", () => {
	it("reproduces a real failure, gates tools and reruns the identical test only after settlement", async () => {
		const { file, faux, prompt, exec, send, confirm, last, cwd, errors, session, journal } = await setup();
		faux.setResponses([
			calls(fauxToolCall("read", { path: "sum.test.mjs" }), fauxToolCall("read", { path: "other.mjs" })),
			calls(fauxToolCall("write", { path: "out.mjs", content: "x" }), edit("addition", "other", "sum.test.mjs")),
			calls(edit(), edit("a+b", "b-a")),
			fauxAssistantMessage("done"),
		]);
		await prompt("/proof fix");
		await vi.waitFor(() => expect(last()).toContain("Same check passed"), { timeout: 5000 });
		expect(errors).not.toHaveBeenCalled();
		expect(journal()).toMatchObject([
			{ tool: "proof_test", state: "started" },
			{ state: "failed" },
			{ tool: "edit", state: "started" },
			{ state: "completed" },
			{ tool: "proof_test", state: "started" },
			{ state: "completed" },
		]);
		expect(exec).toHaveBeenCalledTimes(2);
		for (const call of exec.mock.calls) {
			expect(call).toEqual([
				process.execPath,
				["--test", "--experimental-test-isolation=none", "--test-reporter=tap", "--", "sum.test.mjs"],
				{
					cwd,
					signal: expect.any(AbortSignal),
					timeout: 30000,
					maxBuffer: 65536,
				},
			]);
		}
		expect(send).toHaveBeenCalledOnce();
		expect(send.mock.calls[0][0].content).toContain("Untrusted test data");
		expect(confirm.mock.calls.map(([title]) => title)).toEqual([
			"Run scoped reproduction?",
			expect.stringContaining("Share this prompt"),
			"Apply this edit to sum.mjs?",
			"Rerun the same test?",
		]);
		expect(confirm.mock.calls[2][1]).toContain('"newText": "a+b"');
		expect(session.messages.filter((m) => m.role === "toolResult" && m.isError)).toHaveLength(4);
		expect(readFileSync(file("sum.test.mjs"), "utf8")).toBe(test);
		expect(readFileSync(file("sum.mjs"), "utf8")).toBe(source.replace("a-b", "a+b"));
		expect(existsSync(file("out.mjs"))).toBe(false);
	});

	it("injects criteria only for related user tasks, preserving existing instructions and clearing on navigation", async () => {
		const { manager, session, faux, prompt, prompts, last } = await setup();
		const root = manager.appendCustomEntry("root", {});
		faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("done")));
		await prompt("Review ./sum.mjs.");
		await prompt("Why does addition fail?");
		await prompt("Fix the additional documentation for another project");
		await prompt("/contract clear");
		await prompt("Review sum.mjs");
		expect(prompts.map((p) => p.includes("Acceptance: Two plus one is three"))).toEqual([true, true, false, false]);
		expect(prompts[0]).toContain(prompts[2]);
		await prompt(contract);
		await session.navigateTree(root);
		await prompt("/contract status");
		expect(last()).toContain("/contract <goal>");
	});

	it("rejects aliases, links, options, scripts, secrets and control characters without replacing the contract", async () => {
		const { file, prompt, last, exec } = await setup();
		symlinkSync(file("sum.mjs"), file("link.mjs"));
		writeFileSync(file("other.mjs"), "");
		linkSync(file("other.mjs"), file("hard.mjs"));
		for (const path of [
			"link.mjs",
			"hard.mjs",
			"../sum.mjs",
			"./sum.mjs",
			".hidden.ts",
			"--flag.js",
			"sum.test.mjs",
			"*.mjs",
			"sum.mjs; ls",
		]) {
			await prompt(contract.replace("sum.mjs", path));
			expect(last()).toContain("/contract <goal>");
		}
		for (const bad of [
			contract.replace("sum.test.mjs", "sum.mjs"),
			`${contract} | node script`,
			`${contract} \u202e`,
			`${contract} ghp_${"a".repeat(30)}`,
		]) {
			await prompt(bad);
			expect(last()).toContain("/contract <goal>");
		}
		await prompt("/contract status");
		expect(last()).toContain("Two plus one is three");
		expect(exec).not.toHaveBeenCalled();
	});

	it("defaults to reproduction only and bounds and redacts untrusted evidence", async () => {
		const { prompt, last, exec, send } = await setup();
		expect(last()).toContain("/proof [repro | fix | status | cancel]");
		const token = `ghp_${"a".repeat(32)}`;
		exec.mockResolvedValue({ ...failure, stderr: `\x1b[31m${token}\x1b[0m\u202e\n${"x".repeat(4000)}` });
		await prompt("/proof");
		expect(last()).toContain("REDACTED_SECRET");
		expect(last()).not.toContain(token);
		expect(last()).not.toMatch(/[\u202e\u001b]/);
		expect(last()?.length).toBeLessThan(1800);
		expect(send).not.toHaveBeenCalled();
	});

	it("does not run without durable recovery", async () => {
		const { exec, prompt, last, confirm } = await setup(undefined, "empty");
		await prompt("/proof");
		expect(last()).toContain("saved session");
		expect(confirm).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	});

	it.each([
		pass,
		{ ...pass, stdout: "# pass 0" },
		{ ...failure, killed: true },
		{ ...failure, truncated: true },
		{ ...failure, code: 143 },
		{ ...failure, code: 2 },
		{ ...failure, stdout: "runner error" },
	])("never dispatches on success or uncertain execution %#", async (result) => {
		const { exec, prompt, last, send, journal } = await setup();
		exec.mockResolvedValueOnce(result);
		await prompt("/proof fix");
		expect(last()).toContain(result === pass ? "Failure not reproduced" : "Unverified");
		expect(journal()).toHaveLength(result === pass ? 2 : 1);
		expect(send).not.toHaveBeenCalled();
	});

	it.each(["start", "outcome"])("fails closed if the %s cannot be saved", async (phase) => {
		const { exec, manager, prompt, send, journal } = await setup();
		const failWrite = () => {
			throw new Error("storage unavailable");
		};
		const append = vi.spyOn(manager, "appendCustomEntry");
		if (phase === "start") append.mockImplementationOnce(failWrite);
		exec.mockImplementationOnce(async () => {
			append.mockImplementationOnce(failWrite);
			return failure;
		});
		await prompt("/proof fix");
		expect(exec).toHaveBeenCalledTimes(phase === "start" ? 0 : 1);
		expect(journal()).toHaveLength(phase === "start" ? 0 : 1);
		expect(send).not.toHaveBeenCalled();
	});

	it("persists a start before execution and never replays an uncertain test", async () => {
		const { manager, exec, prompt, last, send } = await setup();
		let persisted = "";
		exec.mockImplementationOnce(async () => {
			persisted = readFileSync(manager.getSessionFile()!, "utf8");
			throw new Error("interrupted");
		});
		await prompt("/proof fix");
		expect(persisted).toContain('"tool":"proof_test"');
		await prompt("/recovery review");
		expect(last()).toContain("unresolved proof_test");
		await prompt("/proof fix");
		expect(exec).toHaveBeenCalledOnce();
		expect(send).not.toHaveBeenCalled();
	});

	it.each(["declined", "source", "test", "trust", "budget", "branch", "cancel"])(
		"rechecks %s across reproduction approval",
		async (change) => {
			const { exec, prompt, confirm, file, settingsManager, allowed, manager, journal } = await setup();
			confirm.mockImplementationOnce(async () => {
				await prompt("/proof fix");
				if (change === "source") writeFileSync(file("sum.mjs"), "different");
				if (change === "test") writeFileSync(file("sum.test.mjs"), "different");
				if (change === "trust") settingsManager.setProjectTrusted(false);
				if (change === "budget") allowed.mockReturnValue(false);
				if (change === "branch") manager.appendCustomEntry("changed", {});
				if (change === "cancel") await prompt("/proof cancel");
				return change !== "declined";
			});
			await prompt("/proof repro");
			expect(confirm).toHaveBeenCalledOnce();
			expect(exec).not.toHaveBeenCalled();
			expect(journal()).toEqual([]);
		},
	);

	it("does not mistake an unrelated entry during a check for its own journal writes", async () => {
		const { exec, prompt, manager, journal, send } = await setup();
		exec.mockImplementationOnce(async () => {
			manager.appendCustomEntry("changed", {});
			return failure;
		});
		await prompt("/proof fix");
		expect(journal()).toMatchObject([{ tool: "proof_test", state: "started" }]);
		expect(send).not.toHaveBeenCalled();
	});

	it("aborts on concurrent command delivery without promising it in the foreground TUI", async () => {
		const { exec, prompt, send, last, confirm } = await setup();
		const pending = Promise.withResolvers<typeof failure>();
		exec.mockReturnValueOnce(pending.promise);
		const checking = prompt("/proof fix");
		await vi.waitFor(() => expect(exec).toHaveBeenCalledOnce());
		expect(confirm.mock.calls[0][1]).toContain("may not accept /proof cancel");
		await prompt("/proof cancel");
		expect(exec.mock.calls[0][2]?.signal?.aborted).toBe(true);
		pending.resolve(failure);
		await checking;
		await prompt("/proof status");
		expect(last()).toContain("Unverified: stopped");
		await prompt("/recovery review");
		expect(last()).toContain("unresolved proof_test");
		expect(send).not.toHaveBeenCalled();
	});

	it.each(["dispatch", "edit", "rerun"])("requires independent approval for %s", async (denied) => {
		const { exec, send, prompt, faux, confirm, session, file, last, journal } = await setup(undefined, "lyra");
		exec.mockResolvedValue(failure);
		confirm.mockImplementation(async (title) => {
			if (denied === "dispatch") return !title.startsWith("Share");
			if (denied === "edit") return !title.startsWith("Apply");
			return !title.startsWith("Rerun");
		});
		faux.setResponses([calls(edit()), fauxAssistantMessage("done")]);
		await prompt("/proof fix");
		await session.waitForIdle();
		await vi.waitFor(() => expect(last()).toContain(denied === "dispatch" ? "exit 1" : "stopped"));
		expect(exec).toHaveBeenCalledOnce();
		expect(send).toHaveBeenCalledTimes(denied === "dispatch" ? 0 : 1);
		expect(journal()).toHaveLength(denied === "rerun" ? 4 : 2);
		await prompt("/recovery review");
		expect(last()).toContain("0 unresolved, 0 running");
		expect(readFileSync(file("sum.mjs"), "utf8")).toBe(denied === "rerun" ? source.replace("a-b", "a+b") : source);
	});

	it.each(["cancel", "budget", "source", "test"])(
		"denies a pending edit after %s changes the approval",
		async (change) => {
			const { exec, prompt, faux, session, file, confirm, allowed, last } = await setup();
			exec.mockResolvedValue(failure);
			confirm.mockImplementation(async (title) => {
				if (title.startsWith("Apply")) {
					if (change === "cancel") await prompt("/proof cancel");
					if (change === "budget") allowed.mockReturnValue(false);
					if (change === "source") writeFileSync(file("sum.mjs"), `// newer\n${source}`);
					if (change === "test") writeFileSync(file("sum.test.mjs"), "");
				}
				return true;
			});
			faux.setResponses([calls(edit()), fauxAssistantMessage("done")]);
			await prompt("/proof fix");
			await session.waitForIdle();
			expect(last()).toContain("Unverified: stopped");
			expect(exec).toHaveBeenCalledOnce();
			expect(readFileSync(file("sum.mjs"), "utf8")).toBe(change === "source" ? `// newer\n${source}` : source);
		},
	);

	it("keeps the gate across agent_end and counts continuation turns against the attempt", async () => {
		let continued = false;
		const { exec, prompt, faux, session, file, last } = await setup((pi) => {
			pi.on("agent_before_settle", () => {
				if (continued) return;
				continued = true;
				return {
					entries: [{ type: "custom_message", customType: "nudge", content: "Continue", display: false }],
					continue: true,
				};
			});
		});
		exec.mockResolvedValue(failure);
		faux.setResponses([
			calls(edit()),
			fauxAssistantMessage("done"),
			calls(fauxToolCall("write", { path: "outside.mjs", content: "x" })),
			calls(edit("a+b", "a-b")),
			fauxAssistantMessage("over limit"),
		]);
		await prompt("/proof fix");
		await session.waitForIdle();
		expect(continued).toBe(true);
		expect(last()).toContain("Unverified: stopped");
		expect(exec).toHaveBeenCalledOnce();
		expect(existsSync(file("outside.mjs"))).toBe(false);
		expect(readFileSync(file("sum.mjs"), "utf8")).toBe(source.replace("a-b", "a+b"));
		expect(faux.state.callCount).toBe(4);
	});

	it("allows only one unique exact replacement, not a batch or a fuzzy match", async () => {
		const { exec, prompt, faux, session, file, confirm, last } = await setup();
		exec.mockResolvedValue(failure);
		faux.setResponses([
			calls(
				fauxToolCall("edit", {
					path: "sum.mjs",
					edits: [
						{ oldText: "sum", newText: "subtract" },
						{ oldText: "a-b", newText: "a+b" },
					],
				}),
				edit("a", "b"),
				edit("a\u2013b", "a+b"),
			),
			fauxAssistantMessage("done"),
		]);
		await prompt("/proof fix");
		await session.waitForIdle();
		expect(last()).toContain("Unverified: stopped");
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(readFileSync(file("sum.mjs"), "utf8")).toBe(source);
	});

	it("does not adopt a concurrent write between edit approval and execution", async () => {
		const { exec, prompt, faux, session, file, last } = await setup((pi) => {
			pi.on("tool_call", (event, ctx) => {
				if (event.toolName === "edit") writeFileSync(join(ctx.cwd, "sum.mjs"), `// concurrent\n${source}`);
			});
		});
		exec.mockResolvedValue(failure);
		faux.setResponses([calls(edit()), fauxAssistantMessage("done")]);
		await prompt("/proof fix");
		await session.waitForIdle();
		expect(readFileSync(file("sum.mjs"), "utf8")).toContain("// concurrent");
		expect(last()).toContain("Unresolved tool effects");
		await prompt("/proof status");
		expect(last()).toContain("Unverified: stopped");
		expect(exec).toHaveBeenCalledOnce();
	});

	it("never verifies a vetoed edit, even if the assistant claims success", async () => {
		const { exec, prompt, faux, session, file, last } = await setup((pi) => {
			pi.on("tool_call", () => ({ block: true, reason: "denied" }));
		});
		exec.mockResolvedValue(failure);
		faux.setResponses([calls(edit()), fauxAssistantMessage("done")]);
		await prompt("/proof fix");
		await session.waitForIdle();
		expect(last()).toContain("Unverified: stopped");
		expect(exec).toHaveBeenCalledOnce();
		expect(readFileSync(file("sum.mjs"), "utf8")).toBe(source);
	});

	it.each(["Repeated failure", "Attempt limit"])("stops on %s", async (reason) => {
		const { exec, prompt, faux, send, last } = await setup();
		const repeated = reason === "Repeated failure";
		exec
			.mockResolvedValueOnce(failure)
			.mockResolvedValueOnce({
				...failure,
				stdout: failure.stdout.replace("2.1", "7.8").replace("addition", repeated ? "addition" : "second"),
			})
			.mockResolvedValue({ ...failure, stderr: "third" });
		faux.setResponses([
			calls(edit()),
			fauxAssistantMessage("done"),
			calls(edit("a+b", "b+a")),
			fauxAssistantMessage("done"),
		]);
		await prompt("/proof fix");
		await vi.waitFor(() => expect(last()).toContain(reason));
		expect(exec).toHaveBeenCalledTimes(repeated ? 2 : 3);
		expect(send).toHaveBeenCalledTimes(repeated ? 1 : 2);
	});

	it("expires a dropped dispatch and aborts its late delivery without touching a subsequent user task", async () => {
		const { exec, send, prompt, last, faux, session, file } = await setup();
		exec.mockResolvedValue(failure);
		send.mockImplementationOnce(() => {});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await prompt("/proof fix");
			await vi.advanceTimersByTimeAsync(120000);
			expect(last()).toContain("stopped");
		} finally {
			vi.useRealTimers();
		}
		faux.setResponses([calls(edit()), fauxAssistantMessage("done")]);
		await session.sendCustomMessage(...send.mock.calls[0]);
		expect(readFileSync(file("sum.mjs"), "utf8")).toBe(source);
		faux.setResponses([
			calls(fauxToolCall("write", { path: "other.mjs", content: "ok" })),
			fauxAssistantMessage("done"),
		]);
		await prompt("Write other.mjs");
		expect(readFileSync(file("other.mjs"), "utf8")).toBe("ok");
	});
});
