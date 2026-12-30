// Offline command integration with a real local graph and proof guards; no provider or subprocess.
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionCommandContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { registerEngineeringTools } from "../src/engineering-tools.ts";
import { registerProofWorkflow } from "../src/proof-workflow.ts";

const task = "Fix addition | math.mjs | math.test.mjs | Two plus one is three";

async function setup() {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "lyra-engineering-")));
	onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	await writeFile(join(cwd, "math.mjs"), `import './ui.mjs'; import './missing';`);
	await writeFile(join(cwd, "ui.mjs"), `import './math.mjs';`);
	await writeFile(join(cwd, "math.test.mjs"), `import './ui.mjs';`);
	await writeFile(join(cwd, "unused.js"), `import './math.test.mjs';`);
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	type Hook = (event: unknown, ctx: ExtensionCommandContext) => unknown;
	const hooks = new Map<string, Hook[]>();
	const sendMessage = vi.fn<ExtensionAPI["sendMessage"]>();
	const exec = vi.fn<ExtensionAPI["exec"]>().mockResolvedValue({
		code: 1,
		stdout: "# fail 1\nrun: arbitrary shell from output",
		stderr: "",
		killed: false,
		truncated: false,
	});
	const pi = {
		registerCommand,
		exec,
		sendMessage,
		on: (name: string, handler: Hook) => {
			hooks.set(name, [...(hooks.get(name) ?? []), handler]);
		},
		getActiveTools: () => ["read", "edit"],
		getAllTools: () => ["read", "edit"].map((name) => ({ name, sourceInfo: { path: `builtin:${name}` } })),
	} as unknown as ExtensionAPI;
	Object.freeze(pi);
	const allowed = vi.fn(() => true);
	const proof = registerProofWorkflow(pi, allowed, () => () => true);
	registerEngineeringTools(pi, proof);
	expect(pi.registerCommand).toBe(registerCommand);
	const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(false);
	const select = vi.fn<ExtensionCommandContext["ui"]["select"]>();
	const trusted = vi.fn(() => true);
	const ctx = {
		cwd,
		mode: "tui",
		hasUI: true,
		isProjectTrusted: trusted,
		isIdle: () => true,
		hasPendingMessages: () => false,
		ui: { notify, confirm, select },
		model: { provider: "offline", id: "fixture" },
		sessionManager: {
			getSessionId: () => "test",
			getSessionFile: () => "saved",
			getLeafId: () => "leaf",
			getEntries: () => [{ type: "message", message: { role: "user" } }],
		},
	} as unknown as ExtensionCommandContext;
	const run = async (name: string, args = "") => {
		await registerCommand.mock.calls.find(([id]) => name === id)![1].handler(args, ctx);
		return notify.mock.calls.at(-1)?.[0];
	};
	const emit = async (name: string, event: unknown) => {
		for (const hook of hooks.get(name)!) {
			const result = await hook(event, ctx);
			if (result !== undefined) return result;
		}
	};
	return { run, emit, select, confirm, exec, sendMessage, trusted, allowed };
}

describe("local engineering reports", () => {
	it("measures real edges, dependency problems and test reachability without running code", async () => {
		const { run, exec, sendMessage } = await setup();
		const report = await run("dna");
		expect(report).toContain("4 JS/TS files, 4 dependencies, 1 unresolved");
		expect(report).toContain("math.mjs <-> ui.mjs");
		expect(report).toContain("unused.js -> math.test.mjs");
		expect(report).toContain("No import path from an indexed test (1): unused.js");
		expect(exec).not.toHaveBeenCalled();
		expect(sendMessage).not.toHaveBeenCalled();
	});
	it("previews multiple roots and transitive test impact once, without claiming acceptance", async () => {
		const { run, trusted } = await setup();
		const report = await run("simulate", "Fix math | math.mjs, unused.js | accepts zero");
		expect(report).toContain("Direct impact (1): ui.mjs");
		expect(report).toContain("Indirect impact (1): math.test.mjs");
		expect(report).toContain("Candidate tests (1): math.test.mjs");
		expect(report).toContain("Acceptance (unverified): accepts zero");
		expect(await run("simulate", "Fix | missing.js | passes")).toContain("Not indexed");
		expect(await run("simulate", "Fix | ../escape.js | passes")).toContain("project-relative");
		trusted.mockReturnValue(false);
		expect(await run("dna")).toContain("trust required");
	});
});

describe("/design", () => {
	it("tries checkout, failure and retry offline and drops changes on close", async () => {
		const { run, select, confirm, sendMessage, exec } = await setup();
		for (const action of ["Checkout", "Add one", "Simulate failure", "Retry", "Close", "Checkout", "Close"])
			select.mockResolvedValueOnce(action);
		await run("design", "demo");
		expect(select.mock.calls[3][0]).toContain("Simulated connection failure");
		expect(select.mock.calls[4][0]).toContain("Simulated success · Notebook × 2 · Total $16");
		await run("design", "demo");
		expect(select.mock.calls[6][0]).toContain("Notebook × 1 · Total $8");
		expect(confirm).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
		expect(sendMessage).not.toHaveBeenCalled();
	});
	it("stops a disposable preferences preview when trust changes", async () => {
		const { run, select, trusted } = await setup();
		select
			.mockResolvedValueOnce("Preferences")
			.mockResolvedValueOnce("Toggle alerts")
			.mockImplementationOnce(async () => {
				trusted.mockReturnValue(false);
				return "Save sample preferences";
			});
		await run("design", "demo");
		expect(select.mock.calls[2][0]).toContain("Email alerts: on");
		expect(select).toHaveBeenCalledTimes(3);
	});
	it("generates and accepts a wireframe through a real session with an offline model", async () => {
		const cwd = await realpath(await mkdtemp(join(tmpdir(), "lyra-design-")));
		onTestFinished(() => rm(cwd, { recursive: true, force: true }));
		const faux = fauxProvider({ provider: "offline-design" });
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
		settingsManager.setProjectTrusted(true);
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: cwd,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noPromptTemplates: true,
			extensionFactories: [
				(pi) =>
					registerEngineeringTools(
						pi,
						registerProofWorkflow(
							pi,
							() => false,
							() => () => false,
						),
					),
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			settingsManager,
			resourceLoader,
			modelRuntime,
			model,
			sessionManager: SessionManager.inMemory(cwd),
		});
		onTestFinished(() => session.dispose());
		const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
		const select = vi.fn<ExtensionCommandContext["ui"]["select"]>().mockResolvedValue("Accept wireframe");
		await session.bindExtensions({
			mode: "tui",
			uiContext: { ...session.extensionRunner.getUIContext(), notify, select, confirm: async () => true },
		});
		faux.setResponses([fauxAssistantMessage("Cart\n[ Buy ]")]);
		await session.prompt("/design Checkout");
		await vi.waitFor(() => expect(notify.mock.calls.at(-1)?.[0]).toContain("Wireframe ready"));
		await session.prompt("/design feedback");
		expect(select.mock.calls[0][0]).toContain("Cart\n[ Buy ]");
		expect(notify.mock.calls.at(-1)?.[0]).toContain("not implemented or verified");
	});
	it("previews a tool-free response and requires fresh consent for each selected revision", async () => {
		const { run, emit, select, confirm, sendMessage } = await setup();
		await run("design", "Checkout");
		expect(sendMessage).not.toHaveBeenCalled();
		confirm.mockResolvedValueOnce(true);
		await run("design", "Checkout");
		const message = sendMessage.mock.calls[0][0];
		await emit("before_agent_start", { messageType: "custom", message });
		expect(await emit("tool_call", { toolName: "bash" })).toMatchObject({ block: true });
		await emit("turn_end", {
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "[ Buy ]" }] },
		});
		await emit("agent_settled", { aborted: false });
		expect(await emit("tool_call", {})).toBeUndefined();
		select.mockResolvedValue("Simplify layout");
		await run("design", "feedback");
		expect(select.mock.calls[0][0]).toContain("[ Buy ]");
		expect(sendMessage).toHaveBeenCalledOnce();
		confirm.mockResolvedValueOnce(true);
		await run("design", "feedback");
		expect(sendMessage.mock.calls[1][0].content).toContain("[ Buy ]\nFeedback: Simplify layout");
		await emit("session_tree", {});
		expect(await run("design", "feedback")).toContain("Start with");
	});
});

describe("/heal", () => {
	it("uses the same contract and proof status without treating mode selection as test approval", async () => {
		const { run, select, confirm, exec } = await setup();
		await run("contract", task);
		select.mockResolvedValue("Reproduce only");
		await run("heal");
		expect(confirm.mock.calls[0][1]).toContain("Two plus one is three");
		expect(await run("proof", "status")).toContain("stopped or cancelled");
		expect(exec).not.toHaveBeenCalled();
	});
	it("runs only proof's fixed test, not log instructions, and honors denied repair consent", async () => {
		const { run, confirm, select, exec, sendMessage } = await setup();
		select.mockResolvedValue("Reproduce, repair and recheck");
		confirm.mockResolvedValueOnce(true);
		expect(await run("heal", task)).toContain("Unverified");
		expect(exec).toHaveBeenCalledOnce();
		expect(exec.mock.calls[0].slice(0, 2)).toEqual([
			process.execPath,
			["--test", "--experimental-test-isolation=none", "--test-reporter=tap", "--", "math.test.mjs"],
		]);
		expect(confirm.mock.calls[1][1]).toContain("Untrusted test data");
		expect(sendMessage).not.toHaveBeenCalled();
		await run("heal", task.replace("math.test.mjs", "other.test.mjs"));
		expect(confirm).toHaveBeenCalledTimes(2);
	});
	it("respects cancellation, live proof budget and project trust", async () => {
		const { run, select, allowed, trusted, exec, confirm } = await setup();
		await run("heal", task);
		select.mockResolvedValue("Reproduce only");
		allowed.mockReturnValue(false);
		expect(await run("heal", task)).toContain("budget");
		trusted.mockReturnValue(false);
		expect(await run("heal")).toContain("trusted");
		expect(confirm).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
	});
});
