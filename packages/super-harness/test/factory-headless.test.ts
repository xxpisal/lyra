// vitest: isolated (mutates process.exitCode and Lyra budget/model env)
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSuperHarnessExtension } from "../src/extension.ts";
import {
	buildFactoryPrompt,
	factoryHeadlessExitCode,
	parseFactoryMaxFixRounds,
	recordFactoryHarnessResult,
	rewriteFactoryCliArgs,
	shouldBlockFactoryFix,
	startFactoryRun,
} from "../src/factory.ts";
import { GENERAL_SUB_HARNESS } from "../src/presets.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { runSubHarness } from "../src/runner.ts";

async function createTestModelRuntime(faux: ReturnType<typeof fauxProvider>, agentDir: string): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const defaultModel = faux.getModel();
	runtime.registerProvider(defaultModel.provider, {
		baseUrl: defaultModel.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		streamSimple: (model, context, options) => faux.provider.streamSimple(model, context, options),
		models: faux.models.map((m) => ({
			id: m.id,
			name: m.name,
			reasoning: m.reasoning,
			input: m.input,
			cost: m.cost,
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
		})),
	});
	return runtime;
}

describe("factory helpers", () => {
	it("defaults the fix-loop cap to 2 and reads LYRA_FACTORY_MAX_FIX_ROUNDS", () => {
		expect(parseFactoryMaxFixRounds(undefined)).toBe(2);
		expect(parseFactoryMaxFixRounds("3")).toBe(3);
		expect(buildFactoryPrompt("add login", 2)).toContain("at most 2 fix rounds");
	});

	it("rewrites lyra factory <task> into a headless /factory prompt", () => {
		expect(rewriteFactoryCliArgs(["factory", "add", "login"])).toEqual(["-p", "/factory add login"]);
		expect(rewriteFactoryCliArgs(["--model", "xai/grok-4.7", "factory", "add login"])).toEqual([
			"--model",
			"xai/grok-4.7",
			"-p",
			"/factory add login",
		]);
		expect(rewriteFactoryCliArgs(["--mode", "json", "-p", "/factory add login"])).toEqual([
			"--mode",
			"json",
			"-p",
			"/factory add login",
		]);
		expect(rewriteFactoryCliArgs(["factory", "--no-verify-gate", "add login"])).toEqual(["-p", "/factory add login"]);
		expect(rewriteFactoryCliArgs(["factory", "--monthly-budget", "25", "add login"])).toEqual([
			"-p",
			"/factory add login",
		]);
		expect(rewriteFactoryCliArgs(["--monthly-budget", "25", "factory", "add login"])).toEqual([
			"-p",
			"/factory add login",
		]);
	});

	it("stops after the default two fix rounds and reports unverified", () => {
		const run = startFactoryRun(2);
		recordFactoryHarnessResult(run, "coding", "implemented");
		recordFactoryHarnessResult(run, "verify", "tests failed");
		expect(shouldBlockFactoryFix(run)).toBe(false);
		recordFactoryHarnessResult(run, "coding", "fix 1");
		recordFactoryHarnessResult(run, "verify", "tests failed");
		expect(shouldBlockFactoryFix(run)).toBe(false);
		recordFactoryHarnessResult(run, "coding", "fix 2");
		recordFactoryHarnessResult(run, "verify", "tests failed");
		expect(shouldBlockFactoryFix(run)).toBe(true);
		expect(run.fixRounds).toBe(2);
		expect(factoryHeadlessExitCode(run)).toBe(1);
		expect(run.summary).toMatch(/unverified/i);
	});
});

describe("headless factory session", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;
	const originalExitCode = process.exitCode;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-super-harness-factory-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		process.exitCode = 0;
		vi.stubEnv("LYRA_LEDGER_PATH", join(tempRoot, "factory-ledger.jsonl"));
		vi.stubEnv("LYRA_BUDGET_PATH", join(tempRoot, "budget.json"));
		vi.stubEnv("LYRA_MONTHLY_BUDGET_USD", "");
		vi.stubEnv("LYRA_MONTHLY_BUDGET_CLI", "");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		process.exitCode = originalExitCode;
		rmSync(tempRoot, { recursive: true, force: true });
	});

	async function createSession(faux: ReturnType<typeof fauxProvider>) {
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const settingsManager = SettingsManager.inMemory();
		const registry = new HarnessRegistry({ cwd, agentDir });
		const sessionManager = SessionManager.inMemory(cwd);
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noPromptTemplates: true,
			noThemes: true,
			noSkills: true,
			extensionFactories: [
				createSuperHarnessExtension({
					registry,
					modelRuntime,
					settingsManager,
					agentDir,
				}),
			],
		});
		await resourceLoader.reload();
		return createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: faux.getModel(),
			noTools: "builtin",
			resourceLoader,
			sessionManager,
			settingsManager,
		});
	}

	function writeVerifyScript(exitCode: number) {
		writeFileSync(
			join(cwd, "package.json"),
			JSON.stringify({
				name: "factory-fixture",
				scripts: { test: `node -e "process.exit(${exitCode})"` },
			}),
		);
	}

	it("waits for /factory to call the model and exits 0 when verification passes", async () => {
		writeVerifyScript(0);
		const faux = fauxProvider({
			provider: "faux-factory-pass",
			models: [{ id: "local", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		});
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("invoke_harness", { harnessId: "verify", task: "Run the project tests." })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("All checks passed."),
			fauxAssistantMessage("Verified: tests passed."),
		]);
		const { session } = await createSession(faux);
		try {
			await session.bindExtensions({ mode: "print" });
			await session.prompt("/factory add a hello function");
			expect(faux.state.callCount).toBeGreaterThan(0);
			expect(session.getLastAssistantText()).toContain("Verified");
			expect(process.exitCode).toBe(0);
		} finally {
			session.dispose();
		}
	});

	it("exits non-zero when verification fails", async () => {
		writeVerifyScript(1);
		const faux = fauxProvider({ provider: "faux-factory-fail" });
		faux.setResponses([fauxAssistantMessage("Could not verify.")]);
		const { session } = await createSession(faux);
		try {
			await session.bindExtensions({ mode: "print" });
			await session.prompt("/factory add a hello function");
			expect(faux.state.callCount).toBeGreaterThan(0);
			expect(process.exitCode).not.toBe(0);
		} finally {
			session.dispose();
		}
	});

	it("stops a factory run when the token cap is hit on a $0-cost model", async () => {
		writeVerifyScript(0);
		vi.stubEnv("LYRA_MAX_TOKENS", "");
		const faux = fauxProvider({
			provider: "faux-factory-tokens",
			models: [{ id: "free-local", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		});
		faux.setResponses([fauxAssistantMessage("x".repeat(400)), fauxAssistantMessage("should not run")]);
		const { session } = await createSession(faux);
		const notify = vi.fn();
		try {
			await session.bindExtensions({
				mode: "print",
				uiContext: { ...session.extensionRunner.getUIContext(), notify },
			});
			await session.prompt("/budget 1");
			await session.prompt("/budget tokens 1");
			await session.prompt("/factory add a hello function");
			expect(notify).toHaveBeenCalledWith(expect.stringMatching(/\$0|cost metadata|token/i), "warning");
			expect(process.exitCode).not.toBe(0);
			expect(notify.mock.calls.some((call) => /token|budget|unverified/i.test(String(call[0])))).toBe(true);
		} finally {
			session.dispose();
		}
	});

	it("caps factory fix rounds at 2 and reports unverified", async () => {
		writeVerifyScript(1);
		const faux = fauxProvider({ provider: "faux-factory-fix-cap" });
		const codingCall = fauxAssistantMessage(
			[fauxToolCall("invoke_harness", { harnessId: "coding", task: "Implement or fix the change." })],
			{ stopReason: "toolUse" },
		);
		const verifyCall = fauxAssistantMessage(
			[fauxToolCall("invoke_harness", { harnessId: "verify", task: "Run the project tests." })],
			{ stopReason: "toolUse" },
		);
		faux.setResponses([
			codingCall,
			fauxAssistantMessage("Implemented."),
			verifyCall,
			fauxAssistantMessage("tests failed"),
			codingCall,
			fauxAssistantMessage("Fixed once."),
			verifyCall,
			fauxAssistantMessage("tests failed"),
			codingCall,
			fauxAssistantMessage("Fixed twice."),
			verifyCall,
			fauxAssistantMessage("tests failed"),
			codingCall,
			fauxAssistantMessage("Should not keep fixing."),
			fauxAssistantMessage("Unverified: fix-round cap reached."),
		]);
		const { session } = await createSession(faux);
		const notify = vi.fn();
		try {
			await session.bindExtensions({
				mode: "print",
				uiContext: { ...session.extensionRunner.getUIContext(), notify },
			});
			await session.prompt("/factory keep fixing forever");
			expect(process.exitCode).not.toBe(0);
			expect(
				`${session.getLastAssistantText() ?? ""}\n${notify.mock.calls.map((call) => String(call[0])).join("\n")}`,
			).toMatch(/unverified/i);
		} finally {
			session.dispose();
		}
	});
});

describe("single-model pin", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-super-harness-pin-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("keeps the session model for fast harnesses when LYRA_DISABLE_FAST_FALLBACK=1", async () => {
		vi.stubEnv("LYRA_DISABLE_FAST_FALLBACK", "1");
		vi.stubEnv("LYRA_PIN_THINKING", "medium");
		const faux = fauxProvider({
			provider: "faux-pin-model",
			models: [
				{ id: "grok-4.7", name: "Grok 4.7", cost: { input: 10, output: 30, cacheRead: 1, cacheWrite: 2 } },
				{ id: "grok-4.7-mini", name: "Grok Mini", cost: { input: 1, output: 3, cacheRead: 0.1, cacheWrite: 0.2 } },
			],
		});
		faux.setResponses([fauxAssistantMessage("Pinned answer.")]);
		const result = await runSubHarness(GENERAL_SUB_HARNESS, "Quick question", {
			cwd,
			agentDir,
			modelRuntime: await createTestModelRuntime(faux, agentDir),
			defaultModel: faux.getModel("grok-4.7"),
			defaultThinkingLevel: "medium",
		});
		expect(result.kind).toBe("completed");
		if (result.kind === "completed") {
			expect(result.model).toBe("faux-pin-model/grok-4.7");
		}
	});
});
