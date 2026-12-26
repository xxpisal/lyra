import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSuperHarnessExtension, SUPER_HARNESS_SPEC_ENTRY } from "../src/extension.ts";
import { LYRA_VERSION, renderLyraFooterLine, renderLyraFooterLines, renderLyraHeaderLines } from "../src/header.ts";
import { HarnessRegistry } from "../src/registry.ts";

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

describe("createSuperHarnessExtension", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-super-harness-ext-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("synthesizes a specialized sub-harness on demand and invokes it", async () => {
		const faux = fauxProvider({ provider: "faux-super-ext" });
		// Call 1 (Super Harness): create a specialized sub-harness on demand
		// Call 2 (Super Harness): invoke the newly created sub-harness
		// Call 3 (Sub-Harness): specialized sub-harness answers the task
		// Call 4 (Super Harness): synthesize final response to user
		let capturedSuperSystemPrompt = "";
		faux.setResponses([
			(context) => {
				const sysMsg = context.messages.find((m) => m.role === "system");
				capturedSuperSystemPrompt =
					sysMsg && typeof sysMsg.content === "string"
						? sysMsg.content
						: Array.isArray(sysMsg?.content)
							? sysMsg.content
									.filter((p): p is { type: "text"; text: string } => p.type === "text")
									.map((p) => p.text)
									.join("\n")
							: "";
				return fauxAssistantMessage(
					[
						fauxToolCall("create_harness", {
							id: "sql-auditor",
							name: "SQL Migration Auditor",
							description: "Audits SQL migrations for lock hazards and unsafe DDL",
							domains: ["sql", "postgres", "migrations"],
							systemPrompt: "You are a PostgreSQL migration lock-hazard specialist.",
							tools: { kind: "preset", preset: "none" },
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage(
				[
					fauxToolCall("invoke_harness", {
						harnessId: "sql-auditor",
						task: "Check: ALTER TABLE users ADD COLUMN bio TEXT DEFAULT '';",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Safe in Postgres 11+: fast metadata-only default without table rewrite."),
			fauxAssistantMessage("Audit complete: Postgres 11+ handles this ADD COLUMN DEFAULT without a table rewrite."),
		]);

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

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: faux.getModel(),
			noTools: "builtin",
			resourceLoader,
			sessionManager,
			settingsManager,
		});

		try {
			await session.bindExtensions({});
			await session.prompt("Audit this Postgres migration: ALTER TABLE users ADD COLUMN bio TEXT DEFAULT '';");

			expect(session.getLastAssistantText()).toContain("Postgres 11+");
			expect(registry.has("sql-auditor")).toBe(true);
			expect(registry.get("sql-auditor")?.source.kind).toBe("ephemeral");

			// System prompt sent to the model uses Lyra's identity with Pi attribution.
			expect(capturedSuperSystemPrompt).toContain("You are **Lyra**");
			expect(capturedSuperSystemPrompt).toContain("Pisal HENG");
			expect(capturedSuperSystemPrompt).toContain("Mario Zechner / Earendil Works");
			expect(capturedSuperSystemPrompt).toContain("## Lyra — Super Harness Orchestration");
			expect(capturedSuperSystemPrompt).toContain("Smart Routing Ladder");
			expect(capturedSuperSystemPrompt).not.toContain("running inside pi");
			expect(capturedSuperSystemPrompt).toContain("`coding`");
			expect(capturedSuperSystemPrompt).toContain("`general`");

			// Ephemeral harness spec is persisted in session custom entries for resume.
			const customEntries = sessionManager
				.getBranch()
				.filter((e) => e.type === "custom" && e.customType === SUPER_HARNESS_SPEC_ENTRY);
			expect(customEntries).toHaveLength(1);
		} finally {
			session.dispose();
		}
	});

	it("restores ephemeral harnesses from session history on session_start", async () => {
		const faux = fauxProvider({ provider: "faux-super-restore" });
		faux.setResponses([fauxAssistantMessage("Ready.")]);

		const modelRuntime = await createTestModelRuntime(faux, agentDir);

		const settingsManager = SettingsManager.inMemory();
		const sessionManager = SessionManager.inMemory(cwd);
		sessionManager.appendCustomEntry(SUPER_HARNESS_SPEC_ENTRY, {
			id: "restored-helper",
			name: "Restored Helper",
			description: "Restored from previous session",
			domains: ["restored"],
			systemPrompt: "You were restored.",
			tools: { kind: "preset", preset: "none" },
		});

		const registry = new HarnessRegistry({ cwd, agentDir });
		expect(registry.has("restored-helper")).toBe(false);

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

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: faux.getModel(),
			noTools: "builtin",
			resourceLoader,
			sessionManager,
			settingsManager,
		});

		try {
			await session.bindExtensions({});
			expect(registry.has("restored-helper")).toBe(true);
		} finally {
			session.dispose();
		}
	});

	it("retains full output for single invoke_harness calls even when <handoff_note> is present", async () => {
		const faux = fauxProvider({ provider: "faux-super-full-output" });
		let toolResultTextSeenByRouter = "";
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("invoke_harness", {
						harnessId: "general",
						task: "Explain what Orion does.",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					"Orion is an interactive CLI game engine with hot-reload mock previews.",
					"",
					"<handoff_note>",
					"- Read PROMPT.md and PROJECT.md",
					"- Follow Build -> Play -> Feedback -> Repeat",
					"</handoff_note>",
				].join("\n"),
			),
			(context) => {
				const toolResult = context.messages.findLast((m) => m.role === "toolResult");
				if (toolResult && Array.isArray(toolResult.content)) {
					toolResultTextSeenByRouter = toolResult.content
						.filter((p): p is { type: "text"; text: string } => p.type === "text")
						.map((p) => p.text)
						.join("\n");
				}
				return fauxAssistantMessage("Orion is an interactive CLI game engine.");
			},
		]);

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

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: faux.getModel(),
			noTools: "builtin",
			resourceLoader,
			sessionManager,
			settingsManager,
		});

		try {
			await session.bindExtensions({});
			await session.prompt("What does Orion do?");
			expect(toolResultTextSeenByRouter).toContain("interactive CLI game engine");
			expect(toolResultTextSeenByRouter).toContain("Build -> Play -> Feedback -> Repeat");
		} finally {
			session.dispose();
		}
	});

	it("renders the Editorial Ribbon ANSI Shadow LYRA v1.0.4 header and footer", () => {
		expect(LYRA_VERSION).toBe("1.0.4");
		const fakeTheme = {
			getColorMode: () => "truecolor" as const,
			fg: (_token: string, text: string) => text,
			bold: (text: string) => text,
		} as unknown as Parameters<typeof renderLyraHeaderLines>[0];
		const usage = { input: 2000, output: 500, cacheRead: 6000, cacheWrite: 0, cost: 0.004, totalTokens: 8500 };

		const lines = renderLyraHeaderLines(fakeTheme, 100, {
			harnessCount: 4,
			usage,
			cwd: "/tmp/demo-repo",
		});
		const joined = lines.join("\n");
		const plain = joined.replace(/\x1b\[[0-9;]*m/g, "");
		expect(joined).not.toContain("\x1b_G");
		expect(joined).not.toContain("\x1b]1337;");
		expect(plain).not.toContain("▎");
		expect(plain).toContain("██╗     ██╗   ██╗██████╗  █████╗");
		expect(plain).toContain("Lyra v1.0.4 · by Pisal HENG");
		expect(plain).toContain("[4 harnesses]");
		expect(plain).toContain("75% cached");

		const freshFooter = renderLyraFooterLine(fakeTheme, 120, {
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: 0 },
			cwd: "/tmp/demo-repo",
			gitBranch: "main",
			gitDirtyCount: 0,
			modelId: "gpt-6.2-sol",
			thinkingLevel: "medium",
			tick: 0,
		}).replace(/\x1b\[[0-9;]*m/g, "");
		expect(freshFooter).toContain("[✦·✧ lyra]");
		expect(freshFooter).toContain("[demo-repo]");
		expect(freshFooter).toContain("[main]");
		expect(freshFooter).not.toContain("$0.00");
		expect(freshFooter).toContain("[gpt-6.2-sol]");

		const footer = renderLyraFooterLine(fakeTheme, 120, {
			usage: { ...usage, cost: 0.042 },
			cwd: "/tmp/demo-repo",
			gitBranch: "main",
			gitDirtyCount: 0,
			contextPercent: 18,
			modelId: "gpt-6.2-sol",
			thinkingLevel: "medium",
			tick: 1,
		}).replace(/\x1b\[[0-9;]*m/g, "");
		expect(footer).toContain("[✧✦· lyra]");
		expect(footer).toContain("[18% · $0.04]");
		expect(footer).toContain("[gpt-6.2-sol]");

		const workingLines = renderLyraFooterLines(fakeTheme, 120, {
			usage,
			cwd: "/tmp/demo-repo",
			gitBranch: "main",
			gitDirtyCount: 6,
			modelId: "gpt-6.2-sol",
			thinkingLevel: "medium",
			isWorking: true,
			activityText: "coding › edit src/cli.ts",
			elapsedMs: 4200,
			stepIndex: 2,
			stepTotal: 3,
			tick: 5,
		}).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
		expect(workingLines).toHaveLength(1);
		expect(workingLines[0]).toContain("■");
		expect(workingLines[0]).toContain("%]");
		expect(workingLines[0]).toContain("[coding:edit (2/3)]");
		expect(workingLines[0]).toContain("[demo-repo]");
		expect(workingLines[0]).toContain("[main !6]");
		expect(workingLines[0]).toContain("[4.2s]");
		expect(workingLines[0]).toContain("[gpt-6.2-sol]");
	});
});
