// vitest: isolated (mutates ledger path, budget path, and monthly cap env)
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
	appendFactoryLedger,
	applyMonthlyBudgetCliArg,
	formatFactoryMonthReadout,
	monthlyFactoryCapMessage,
	readFactoryLedger,
	readSavedMonthlyBudgetUsd,
	resolveMonthlyBudgetUsd,
	sumFactoryMonth,
	takeMonthlyBudgetCliArg,
	writeSavedMonthlyBudgetUsd,
} from "../src/ledger.ts";
import { HarnessRegistry } from "../src/registry.ts";

describe("factory monthly ledger", () => {
	let tempRoot: string;
	let ledgerPath: string;
	let budgetPath: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "lyra-factory-ledger-"));
		ledgerPath = join(tempRoot, "factory-ledger.jsonl");
		budgetPath = join(tempRoot, "budget.json");
		vi.stubEnv("LYRA_LEDGER_PATH", ledgerPath);
		vi.stubEnv("LYRA_BUDGET_PATH", budgetPath);
		vi.stubEnv("LYRA_MONTHLY_BUDGET_USD", "");
		vi.stubEnv("LYRA_MONTHLY_BUDGET_CLI", "");
		vi.stubEnv("LYRA_MONTHLY_MAX_TOKENS", "");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("appends one JSONL record per factory run", () => {
		appendFactoryLedger(
			{
				timestamp: "2026-12-10T12:00:00.000Z",
				task: "add login",
				issue: 12,
				branch: "factory/issue-12",
				inputTokens: 10,
				outputTokens: 20,
				costUsd: 0.04,
				durationMs: 1500,
				status: "pass",
			},
			ledgerPath,
		);
		const lines = readFileSync(ledgerPath, "utf-8").trim().split("\n");
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toMatchObject({
			task: "add login",
			issue: 12,
			branch: "factory/issue-12",
			inputTokens: 10,
			outputTokens: 20,
			costUsd: 0.04,
			status: "pass",
		});
	});

	it.each(["pass", "fail"] as const)(
		"retains unverified worker-only runs with status %s and counts their spend",
		(status) => {
			const now = new Date();
			const entry = {
				timestamp: now.toISOString(),
				task: "worker reports only",
				branch: "main",
				inputTokens: 10,
				outputTokens: 20,
				costUsd: 1.25,
				durationMs: 100,
				status,
			} as const;
			appendFactoryLedger({ ...entry, verification: "unverified" });
			appendFactoryLedger(entry);
			const entries = readFactoryLedger();
			expect(entries).toStrictEqual([{ ...entry, verification: "unverified" }, entry]);
			expect(sumFactoryMonth(entries, now)).toEqual({ tokens: 60, costUsd: 2.5 });
		},
	);

	it("refuses a run when LYRA_MONTHLY_BUDGET_USD is already reached", () => {
		appendFactoryLedger(
			{
				timestamp: new Date().toISOString(),
				task: "prior",
				branch: "main",
				inputTokens: 1,
				outputTokens: 1,
				costUsd: 1.25,
				durationMs: 10,
				status: "pass",
			},
			ledgerPath,
		);
		vi.stubEnv("LYRA_MONTHLY_BUDGET_USD", "1.00");
		expect(monthlyFactoryCapMessage()).toMatch(/Monthly budget cap reached/);
	});

	it("refuses a run when LYRA_MONTHLY_MAX_TOKENS is already reached", () => {
		appendFactoryLedger(
			{
				timestamp: new Date().toISOString(),
				task: "prior",
				branch: "main",
				inputTokens: 40,
				outputTokens: 10,
				costUsd: 0,
				durationMs: 10,
				status: "fail",
			},
			ledgerPath,
		);
		vi.stubEnv("LYRA_MONTHLY_MAX_TOKENS", "50");
		expect(monthlyFactoryCapMessage()).toMatch(/Monthly token cap reached/);
	});

	it("shows month spend without a cap when no monthly budget is set", () => {
		appendFactoryLedger(
			{
				timestamp: new Date().toISOString(),
				task: "chrome",
				branch: "main",
				inputTokens: 100,
				outputTokens: 50,
				costUsd: 12.4,
				durationMs: 10,
				status: "pass",
			},
			ledgerPath,
		);
		expect(resolveMonthlyBudgetUsd()).toBeUndefined();
		expect(monthlyFactoryCapMessage(new Date(), ledgerPath)).toBeUndefined();
		expect(formatFactoryMonthReadout(new Date(), ledgerPath)).toBe("$12.40");
	});

	it("formats the status strip with the configured monthly cap", () => {
		appendFactoryLedger(
			{
				timestamp: new Date().toISOString(),
				task: "chrome",
				branch: "main",
				inputTokens: 100,
				outputTokens: 50,
				costUsd: 12.4,
				durationMs: 10,
				status: "pass",
			},
			ledgerPath,
		);
		writeSavedMonthlyBudgetUsd(100, budgetPath);
		expect(formatFactoryMonthReadout(new Date(), ledgerPath)).toBe("$12.40/$100");
		writeSavedMonthlyBudgetUsd(25, budgetPath);
		expect(formatFactoryMonthReadout(new Date(), ledgerPath)).toBe("$12.40/$25");
	});

	it("saves and clears the monthly budget in user config", () => {
		writeSavedMonthlyBudgetUsd(100, budgetPath);
		expect(readSavedMonthlyBudgetUsd(budgetPath)).toBe(100);
		expect(resolveMonthlyBudgetUsd()).toBe(100);
		writeSavedMonthlyBudgetUsd(undefined, budgetPath);
		expect(readSavedMonthlyBudgetUsd(budgetPath)).toBeUndefined();
		expect(resolveMonthlyBudgetUsd()).toBeUndefined();
	});

	it("resolves monthly budget as CLI flag, then env var, then saved config", () => {
		writeSavedMonthlyBudgetUsd(25, budgetPath);
		expect(resolveMonthlyBudgetUsd()).toBe(25);

		vi.stubEnv("LYRA_MONTHLY_BUDGET_USD", "50");
		expect(resolveMonthlyBudgetUsd()).toBe(50);

		const parsed = applyMonthlyBudgetCliArg(["factory", "--monthly-budget", "80", "add login"]);
		expect(parsed).toEqual({ args: ["factory", "add login"], usd: 80 });
		expect(resolveMonthlyBudgetUsd()).toBe(80);
		expect(takeMonthlyBudgetCliArg(["--monthly-budget=12.5", "factory", "task"]).usd).toBe(12.5);
	});

	it("refuses a run when the saved monthly budget is already reached", () => {
		appendFactoryLedger(
			{
				timestamp: new Date().toISOString(),
				task: "prior",
				branch: "main",
				inputTokens: 1,
				outputTokens: 1,
				costUsd: 1.25,
				durationMs: 10,
				status: "pass",
			},
			ledgerPath,
		);
		writeSavedMonthlyBudgetUsd(1, budgetPath);
		expect(monthlyFactoryCapMessage()).toMatch(/Monthly budget cap reached/);
	});

	it("rolls monthly totals over on a new calendar month", () => {
		appendFactoryLedger(
			{
				timestamp: new Date(2026, 10, 15, 12).toISOString(),
				task: "november",
				branch: "main",
				inputTokens: 100,
				outputTokens: 50,
				costUsd: 9,
				durationMs: 10,
				status: "pass",
			},
			ledgerPath,
		);
		appendFactoryLedger(
			{
				timestamp: new Date(2026, 11, 15, 12).toISOString(),
				task: "december",
				branch: "main",
				inputTokens: 3,
				outputTokens: 2,
				costUsd: 0.1,
				durationMs: 10,
				status: "pass",
			},
			ledgerPath,
		);
		const december = sumFactoryMonth(readFactoryLedger(ledgerPath), new Date(2026, 11, 20, 12));
		expect(december.costUsd).toBeCloseTo(0.1);
		expect(december.tokens).toBe(5);
		vi.stubEnv("LYRA_MONTHLY_BUDGET_USD", "1");
		expect(monthlyFactoryCapMessage(new Date(2026, 11, 20, 12), ledgerPath)).toBeUndefined();
	});
});

describe("headless factory monthly cap", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;
	const originalExitCode = process.exitCode;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "lyra-factory-cap-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		process.exitCode = 0;
		vi.stubEnv("LYRA_LEDGER_PATH", join(tempRoot, "factory-ledger.jsonl"));
		vi.stubEnv("LYRA_BUDGET_PATH", join(tempRoot, "budget.json"));
		vi.stubEnv("LYRA_MONTHLY_BUDGET_USD", "");
		vi.stubEnv("LYRA_MONTHLY_BUDGET_CLI", "");
		writeFileSync(
			join(cwd, "package.json"),
			JSON.stringify({ name: "cap-fixture", scripts: { test: 'node -e "process.exit(0)"' } }),
		);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		process.exitCode = originalExitCode;
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("exits before calling the model when the monthly budget is already spent", async () => {
		appendFactoryLedger({
			timestamp: new Date().toISOString(),
			task: "prior",
			branch: "main",
			inputTokens: 8,
			outputTokens: 8,
			costUsd: 2,
			durationMs: 5,
			status: "pass",
		});
		vi.stubEnv("LYRA_MONTHLY_BUDGET_USD", "1");

		const faux = fauxProvider({ provider: "faux-factory-monthly-cap" });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("invoke_harness", { harnessId: "verify", task: "Run tests." })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("should not run"),
		]);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const defaultModel = faux.getModel();
		modelRuntime.registerProvider(defaultModel.provider, {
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
		const settingsManager = SettingsManager.inMemory();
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
					registry: new HarnessRegistry({ cwd, agentDir }),
					modelRuntime,
					settingsManager,
					agentDir,
				}),
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: faux.getModel(),
			noTools: "builtin",
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
		});
		try {
			await session.bindExtensions({ mode: "print" });
			await session.prompt("/factory should not start");
			expect(faux.state.callCount).toBe(0);
			expect(process.exitCode).not.toBe(0);
		} finally {
			session.dispose();
		}
	});

	it("starts a headless run when month spend is high and no monthly budget is set", async () => {
		appendFactoryLedger({
			timestamp: new Date().toISOString(),
			task: "prior",
			branch: "main",
			inputTokens: 8,
			outputTokens: 8,
			costUsd: 80,
			durationMs: 5,
			status: "pass",
		});

		const faux = fauxProvider({ provider: "faux-factory-uncapped" });
		faux.setResponses([fauxAssistantMessage("working")]);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const defaultModel = faux.getModel();
		modelRuntime.registerProvider(defaultModel.provider, {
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
		const settingsManager = SettingsManager.inMemory();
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
					registry: new HarnessRegistry({ cwd, agentDir }),
					modelRuntime,
					settingsManager,
					agentDir,
				}),
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: faux.getModel(),
			noTools: "builtin",
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
		});
		try {
			await session.bindExtensions({ mode: "print" });
			await session.prompt("/factory still allowed");
			expect(faux.state.callCount).toBeGreaterThan(0);
		} finally {
			session.dispose();
		}
	});
});

describe("/budget monthly", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;
	let budgetPath: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "lyra-budget-cmd-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		budgetPath = join(tempRoot, "budget.json");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		vi.stubEnv("LYRA_LEDGER_PATH", join(tempRoot, "factory-ledger.jsonl"));
		vi.stubEnv("LYRA_BUDGET_PATH", budgetPath);
		vi.stubEnv("LYRA_MONTHLY_BUDGET_USD", "");
		vi.stubEnv("LYRA_MONTHLY_BUDGET_CLI", "");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("saves and clears the monthly budget from /budget monthly", async () => {
		const faux = fauxProvider({ provider: "faux-budget-monthly" });
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const defaultModel = faux.getModel();
		modelRuntime.registerProvider(defaultModel.provider, {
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
		const settingsManager = SettingsManager.inMemory();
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
					registry: new HarnessRegistry({ cwd, agentDir }),
					modelRuntime,
					settingsManager,
					agentDir,
				}),
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: faux.getModel(),
			noTools: "builtin",
			resourceLoader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
		});
		const notify = vi.fn();
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify } });
			await session.prompt("/budget monthly 100");
			expect(readSavedMonthlyBudgetUsd(budgetPath)).toBe(100);
			expect(notify).toHaveBeenLastCalledWith("Set monthly budget to $100.00.", "info");
			await session.prompt("/budget monthly off");
			expect(readSavedMonthlyBudgetUsd(budgetPath)).toBeUndefined();
			await session.prompt("/budget monthly 25");
			await session.prompt("/budget monthly clear");
			expect(readSavedMonthlyBudgetUsd(budgetPath)).toBeUndefined();
			expect(resolveMonthlyBudgetUsd()).toBeUndefined();
		} finally {
			session.dispose();
		}
	});
});
