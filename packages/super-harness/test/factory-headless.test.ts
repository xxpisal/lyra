// vitest: isolated (mutates process.exitCode and Lyra budget/model env)
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	buildFactoryPlan,
	buildFactoryPrompt,
	factoryBlockers,
	factoryHeadlessExitCode,
	parseFactoryMaxFixRounds,
	recordFactoryHarnessResult,
	recordFactoryOutcome,
	rewriteFactoryCliArgs,
	shouldBlockFactoryFix,
	startFactoryRun,
} from "../src/factory.ts";
import { GENERAL_SUB_HARNESS } from "../src/presets.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { createEmptyUsage, runSubHarness } from "../src/runner.ts";
import type { InvokeHarnessOutcome } from "../src/types.ts";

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

	it("maps acceptance IDs onto a fork and join without spawning calls per item", () => {
		const task = "- validate tokens\n  without logging them\n- document expiry";
		const plan = buildFactoryPlan(task);
		expect(plan.acceptance).toEqual([
			{ id: "A1", scope: "- validate tokens\n  without logging them", dependsOn: [] },
			{ id: "A2", scope: "- document expiry", dependsOn: [] },
		]);
		expect(plan.steps.map(({ id, dependsOn }) => [id, dependsOn])).toEqual([
			["scout", []],
			["implement", ["scout"]],
			["verify", ["implement"]],
			["review", ["implement"]],
			["report", ["verify", "review"]],
		]);
		const prompt = buildFactoryPrompt(task, 1);
		expect(prompt).toContain("A2: - document expiry");
		expect(prompt).toContain("report [after: verify + review]");
		expect(prompt).toContain("blockers");
		expect(buildFactoryPrompt("1. migrate\n2. switch reads", 1)).toContain("A2 [after: A1]: 2. switch reads");
		const fenced = "Check this example:\n```\n- not a requirement\n```";
		expect(buildFactoryPlan(fenced).acceptance).toEqual([{ id: "A1", scope: fenced, dependsOn: [] }]);
	});

	it("requires current worker results and an observed project gate, not prose", () => {
		const run = startFactoryRun();
		const pass = { ran: true, ok: true };
		const approve = '<review verdict="approve">No findings.</review>';
		recordFactoryHarnessResult(run, "reviewer", approve);
		expect(factoryHeadlessExitCode(run, pass)).toBe(1);
		for (const report of [
			"",
			"tests failed",
			"lint not run",
			"2 errors",
			"Tests exited with code 1",
			"Checks blocked",
			"ok",
			"lint: exit 0; tests: exit 2",
			"lint: exit 0; integration: exit code was 1",
			"lint: exit 0; integration: exit status unavailable",
			"lint: exit 0; integration: exit 0.5",
			"lint: exit 0; integration: exit 0 or 1",
			"lint and tests: exit 0, 1 respectively",
			"exit 0/1",
			"exit 0 and 1",
			"exit 0 and/or 1",
			'exit "0", "1"',
			"exit '0' / '1'",
			"lint: exit 0; tests: exit `0` or `1`",
			"lint: exit 0; tests skipped",
		]) {
			recordFactoryHarnessResult(run, "verify", report);
			expect(factoryHeadlessExitCode(run, "skipped")).toBe(1);
			expect(factoryHeadlessExitCode(run, pass)).toBe(1);
		}
		recordFactoryHarnessResult(run, "verify", "All checks passed (exit 0), 0 failed, no errors");
		expect(run.lastVerify).toBeUndefined();
		expect(factoryHeadlessExitCode(run)).toBe(1);
		expect(factoryHeadlessExitCode(run, { ran: false, ok: true })).toBe(1);
		expect(factoryHeadlessExitCode(run, { ran: true, ok: false })).toBe(1);
		expect(factoryHeadlessExitCode(run, pass)).toBe(0);
		for (const output of [
			"",
			"approved",
			`Example: ${approve}`,
			`${approve}${approve}`,
			'<review verdict="request_changes">Fix.</review>',
		]) {
			recordFactoryHarnessResult(run, "reviewer", output);
			expect(factoryHeadlessExitCode(run, pass)).toBe(1);
		}
		recordFactoryHarnessResult(run, "reviewer", approve, "aborted");
		expect(factoryHeadlessExitCode(run, pass)).toBe(1);
		recordFactoryHarnessResult(run, "reviewer", approve);
		recordFactoryHarnessResult(run, "verify", "ok", "failed");
		expect(factoryHeadlessExitCode(run, pass)).toBe(1);
		recordFactoryHarnessResult(run, "coding", "changed");
		expect(factoryBlockers(run, pass)).toEqual(["verify report missing", "review approval missing"]);
	});

	it("discards previous, concurrent and same-batch proof but accepts checks after coding", () => {
		const run = startFactoryRun();
		const usage = createEmptyUsage();
		const base = { kind: "completed", usage, turns: 1, task: "test", handoffNote: "" } as const;
		const coding = { ...base, harnessId: "coding", output: "changed" };
		const checks: InvokeHarnessOutcome = {
			mode: "parallel",
			usage,
			results: [
				{ ...base, harnessId: "verify", output: "test: exit 0" },
				{ ...base, harnessId: "reviewer", output: '<review verdict="approve">Clean.</review>' },
			],
		};
		const gate = { ran: true, ok: true };
		const local = [run.cwd, run.cwd, run.cwd, run.cwd];
		recordFactoryOutcome(run, checks, run.revision, ["isolated-1", "isolated-2"]);
		expect(factoryBlockers(run, gate)).toEqual(["verify report missing", "review approval missing"]);
		recordFactoryOutcome(run, checks, run.revision, [run.cwd, "alternate"]);
		expect(factoryBlockers(run, gate)).toEqual(["review approval missing"]);
		recordFactoryOutcome(
			run,
			{
				...checks,
				results: [
					{ ...base, harnessId: "verify", output: "Checks blocked" },
					{ ...base, harnessId: "reviewer", output: '<review verdict="request_changes">Fix.</review>' },
					...checks.results,
				],
			},
			run.revision,
			local,
		);
		expect(factoryBlockers(run, gate)).toEqual(["verify worker blocked", "review requested changes"]);
		for (const results of [
			[coding, ...checks.results],
			[...checks.results, coding],
		]) {
			const before = run.revision;
			recordFactoryOutcome(run, checks, before, local);
			expect(factoryBlockers(run, gate)).toEqual([]);
			recordFactoryOutcome(run, { ...checks, results }, before, local);
			recordFactoryOutcome(run, checks, before, local);
			expect(factoryBlockers(run, gate)).toEqual(["verify report missing", "review approval missing"]);
		}
		const chain: InvokeHarnessOutcome = { ...checks, mode: "chain", results: [coding, ...checks.results] };
		recordFactoryOutcome(run, chain, run.revision, ["alternate", run.cwd, run.cwd]);
		expect(factoryBlockers(run, gate)).toEqual(["implementation interrupted"]);
		recordFactoryOutcome(run, chain, run.revision, local);
		expect(factoryBlockers(run, gate)).toEqual([]);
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
				scripts: { check: `node -e "process.exit(${exitCode})"` },
			}),
		);
	}

	it.each(["gate", "disabled", "interactive", "alternate"])("records factory status: %s", async (policy) => {
		const interactive = policy === "interactive";
		vi.stubEnv("LYRA_NO_VERIFY_GATE", policy === "disabled" ? "1" : "");
		const notify = vi.fn();
		writeVerifyScript(policy === "gate" || policy === "alternate" ? 0 : 1);
		const verify = {
			harnessId: "verify",
			task: "Run the project tests.",
			...(policy === "alternate" && { cwd: tempRoot }),
		};
		const faux = fauxProvider({
			provider: "faux-factory-pass",
			models: [{ id: "local", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("invoke_harness", verify)], { stopReason: "toolUse" }),
			fauxAssistantMessage("check: exit 0"),
			fauxAssistantMessage([fauxToolCall("invoke_harness", { harnessId: "reviewer", task: "Review the change." })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage('<review verdict="approve">No findings.</review>'),
			fauxAssistantMessage("Workers returned."),
		]);
		const { session } = await createSession(faux);
		try {
			await session.bindExtensions({
				mode: interactive ? "rpc" : "print",
				uiContext: { ...session.extensionRunner.getUIContext(), notify },
			});
			await session.prompt("/factory add a hello function");
			if (interactive)
				await vi.waitFor(() =>
					expect(notify).toHaveBeenCalledWith(expect.stringContaining("worker reports only"), "warning"),
				);
			const entry = JSON.parse(readFileSync(join(tempRoot, "factory-ledger.jsonl"), "utf8"));
			if (policy === "alternate") {
				expect(entry.status).toBe("fail");
				expect(process.exitCode).toBe(1);
				expect(notify).toHaveBeenCalledWith(expect.stringContaining("verify report missing"), "warning");
				return;
			}
			expect(entry.status).toBe("pass");
			if (policy !== "gate") {
				expect(entry.verification).toBe("unverified");
				expect(notify).toHaveBeenCalledWith(expect.stringContaining("Unverified: project gate skipped"), "warning");
			}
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
