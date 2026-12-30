import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
import { CODING_PROMPT, CODING_SUITE, CODING_TASKS } from "../src/coding-evaluation.ts";
import { EVALUATION_SUITE, formatCodingReminders, formatEvaluation } from "../src/evaluation.ts";
import { loadEvaluations, saveEvaluation } from "../src/evaluation-store.ts";
import { createSuperHarnessExtension, SUPER_HARNESS_SPEC_ENTRY } from "../src/extension.ts";
import { LYRA_VERSION, renderLyraFooterLine, renderLyraHeaderLines, renderLyraIdleLogoLines } from "../src/header.ts";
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
				(pi) => {
					pi.on("before_agent_start", ({ systemPromptOptions }) => {
						systemPromptOptions.promptGuidelines.push("Report lock hazards before suggesting changes.");
						systemPromptOptions.toolGuidelines.invoke_harness = ["Delegate migration audits read-only."];
						systemPromptOptions.sections.migrations = "<docs>Follow the local migration policy.</docs>";
					});
				},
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
			expect(capturedSuperSystemPrompt).toContain("### Adaptive replies");
			expect(capturedSuperSystemPrompt).toContain("Never invent results");
			expect(capturedSuperSystemPrompt).not.toContain("running inside pi");
			expect(capturedSuperSystemPrompt).not.toContain("Pi documentation (read only");
			expect(capturedSuperSystemPrompt).toContain("- Report lock hazards before suggesting changes.");
			expect(capturedSuperSystemPrompt).toContain("- Delegate migration audits read-only.");
			expect(capturedSuperSystemPrompt).toContain("<docs>Follow the local migration policy.</docs>");
			expect(capturedSuperSystemPrompt).toContain("Honor explicit user routes first, then any pinned harness");
			expect(capturedSuperSystemPrompt).toContain("choose the cheapest route only among equally capable routes");
			expect(capturedSuperSystemPrompt).toContain(
				"Prioritize correctness, security, completeness, and verification over token or cost savings",
			);
			expect(capturedSuperSystemPrompt).toContain("Never skip necessary research, review, or tests");
			expect(capturedSuperSystemPrompt).toContain(
				"If a budget blocks completion, disclose what remains unfinished or unverified",
			);
			expect(capturedSuperSystemPrompt).toContain("obtain user authorization before raising limits");
			expect(capturedSuperSystemPrompt).toContain(
				"Answer simple questions directly when conversation context suffices",
			);
			expect(capturedSuperSystemPrompt).toContain("Risk or uncertainty overrides file count");
			expect(capturedSuperSystemPrompt).toContain("`general` (fast) for Q&A");
			expect(capturedSuperSystemPrompt).toContain("`research` for read-only exploration");
			expect(capturedSuperSystemPrompt).toContain("`coding` for implementation");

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

		const { session } = await createTestSession(faux);
		try {
			await session.bindExtensions({});
			await session.prompt("What does Orion do?");
			expect(toolResultTextSeenByRouter).toContain("interactive CLI game engine");
			expect(toolResultTextSeenByRouter).toContain("Build -> Play -> Feedback -> Repeat");
		} finally {
			session.dispose();
		}
	});

	async function createTestSession(faux: ReturnType<typeof fauxProvider>, options: { commandMenus?: boolean } = {}) {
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
					...options,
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

	it("exposes Lyra commands in CLI menu mode and shares watch state with subscriptions", async () => {
		const faux = fauxProvider({ provider: "faux-cli-controls" });
		const { session } = await createTestSession(faux, { commandMenus: true });
		const notify = vi.fn();
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify } });
			const names = session.extensionRunner.getRegisteredCommands().map((command) => command.invocationName);
			expect(session.extensionRunner.getCommandDiagnostics()).toEqual([]);
			expect(names).toEqual(
				expect.arrayContaining([
					"control",
					"memory",
					"brain",
					"context",
					"forge",
					"council",
					"autopilot",
					"mission",
					"ghost",
					"contract",
					"proof",
					"heal",
					"design",
					"simulate",
					"dna",
					"watch",
					"subscribe",
					"timeline",
					"changes",
					"pr",
					"permissions",
					"checkpoint",
					"alternatives",
					"browser-test",
					"graph",
					"impact",
					"architecture",
				]),
			);
			await session.prompt("/watch ci");
			await session.prompt("/subscribe status");
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Watch CI events: on"), "info");
			await session.prompt("/subscribe cancel");
			await session.prompt("/watch status");
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Watch CI events: off"), "info");
			expect(faux.state.callCount).toBe(0);
		} finally {
			session.dispose();
		}
	});

	it("admits only the approved council panel, excludes concurrent work and charges session usage", async () => {
		vi.stubEnv("LYRA_NO_UPDATE_CHECK", "1");
		vi.stubEnv("LYRA_DISABLE_FAST_FALLBACK", undefined);
		vi.stubEnv("LYRA_MODEL_FAST", undefined);
		const faux = fauxProvider({ provider: "faux-panel", models: [{ id: "main" }, { id: "peer" }] });
		const { session } = await createTestSession(faux, { commandMenus: true });
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		const targets: string[] = [];
		for (const text of ["First", "Second", "Judgment"]) {
			faux.appendResponses([
				async (_context, _options, _state, model) => {
					targets.push(model.id);
					if (targets.length === 1) await session.prompt("/evaluate coding");
					return fauxAssistantMessage(text);
				},
			]);
		}
		try {
			await session.bindExtensions({
				mode: "tui",
				uiContext: { ...session.extensionRunner.getUIContext(), notify, confirm },
			});
			await session.prompt("/fallback off");
			await session.prompt("/fallback order faux-panel/peer");
			await session.prompt("/fallback paid on");
			await session.prompt("/council Compare approaches");
			await session.prompt("/fallback on");
			await session.prompt("/harness research");
			await session.prompt("/council Compare approaches");
			await session.prompt("/harness auto");
			const journal = "super-harness:recovery:v1";
			const id = "a".repeat(24);
			session.sessionManager.appendCustomEntry(journal, { id, state: "started", tool: "write" });
			await session.prompt("/council Compare approaches");
			await session.prompt("/evaluate coding");
			expect(confirm).not.toHaveBeenCalled();
			session.sessionManager.appendCustomEntry(journal, { id, state: "acknowledged" });
			await session.prompt("/council Compare approaches");
			await vi.waitFor(() => expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Judgment"), "info"));
			expect(targets).toEqual(["main", "peer", "main"]);
			expect(confirm).toHaveBeenCalledTimes(1);
			await session.prompt("/budget tokens 1");
			await session.prompt("/council Compare approaches");
			expect(confirm).toHaveBeenCalledTimes(1);
			expect(faux.state.callCount).toBe(3);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			vi.unstubAllEnvs();
		}
	});

	it("saves offline evaluations and shows insights and recommendations without edits or model calls", async () => {
		const faux = fauxProvider({ provider: "faux-super-evaluation" });
		const { session } = await createTestSession(faux);
		const notify = vi.fn();
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify } });
			await session.prompt("/evaluate");
			const history = loadEvaluations(cwd);
			expect(history).toHaveLength(1);
			expect(notify).toHaveBeenLastCalledWith(formatEvaluation("evaluate", history), "info");

			const files = readdirSync(cwd, { recursive: true });
			for (const command of ["insights", "improve", "lessons"] as const) {
				await session.prompt(`/${command}`);
				expect(notify).toHaveBeenLastCalledWith(formatEvaluation(command, history), "info");
				expect(loadEvaluations(cwd)).toEqual(history);
				expect(readdirSync(cwd, { recursive: true })).toEqual(files);
			}
			expect(faux.state.callCount).toBe(0);
		} finally {
			session.dispose();
		}
	});

	it("confirms an isolated coding prompt, saves its score and reports without further calls or edits", async () => {
		const faux = fauxProvider({ provider: "faux-super-coding" });
		const { provider, id } = faux.getModel();
		const stream = vi.spyOn(faux.provider, "streamSimple");
		faux.setResponses([
			fauxAssistantMessage("Private conversation reply"),
			fauxAssistantMessage(
				JSON.stringify({
					algorithm: { body: "return 0;", tests: [{ intervals: [], expected: 0 }] },
					debugging: `const seen = new Set(); let total = 0;
for (const [id, delta] of transactions) {
	if (seen.has(id)) continue;
	seen.add(id);
	total += delta;
}
return total;`,
				}),
			),
		]);
		const { session } = await createTestSession(faux);
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), confirm, notify } });
			await session.prompt("Private project details");
			stream.mockClear();
			await session.prompt("/evaluate coding");
			expect(confirm).toHaveBeenCalledExactlyOnceWith(
				"Run coding evaluation?",
				`Send 5 fixed engineering challenges to ${provider}/${id} in one paid request? No tools or project context will be included. The response is limited to 4096 tokens.`,
				expect.objectContaining({ signal: expect.any(AbortSignal) }),
			);
			expect(stream).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ provider, id }),
				{ messages: [{ role: "user", content: CODING_PROMPT, timestamp: expect.any(Number) }] },
				expect.objectContaining({ maxTokens: 4096, maxRetries: 0 }),
			);
			expect(session.getLastAssistantText()).toBe("Private conversation reply");
			const history = loadEvaluations(cwd);
			expect(history).toEqual([
				{
					suite: CODING_SUITE,
					timestamp: expect.any(String),
					model: { provider, id },
					failed: [
						"correctness.unsorted",
						"correctness.overlap",
						"correctness.nested",
						"correctness.negative",
						"verification.coverage",
						...CODING_TASKS.filter(({ key }) => key !== "algorithm" && key !== "debugging").flatMap(
							({ checks }) => checks.map(({ id }) => id),
						),
					],
				},
			]);
			expect(notify).toHaveBeenLastCalledWith(formatEvaluation("evaluate", history, { provider, id }), "info");

			const files = readdirSync(cwd, { recursive: true });
			for (const command of ["insights", "improve", "lessons"] as const) {
				await session.prompt(`/${command} coding`);
				expect(notify).toHaveBeenLastCalledWith(formatEvaluation(command, history, { provider, id }), "info");
				expect(loadEvaluations(cwd)).toEqual(history);
				expect(readdirSync(cwd, { recursive: true })).toEqual(files);
			}
			expect(confirm).toHaveBeenCalledTimes(1);
			expect(faux.state.callCount).toBe(2);
		} finally {
			session.dispose();
		}
	});

	it("verifies the latest offline failure without calling the model or saving the trial", async () => {
		const faux = fauxProvider({ provider: "faux-super-verify" });
		const { session } = await createTestSession(faux);
		const notify = vi.fn();
		const confirm = vi.fn();
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), confirm, notify } });
			saveEvaluation(cwd, {
				suite: EVALUATION_SUITE,
				timestamp: "2026-01-01T00:00:00.000Z",
				failed: ["budget.tokens"],
			});
			const history = saveEvaluation(cwd, {
				suite: EVALUATION_SUITE,
				timestamp: "2026-01-02T00:00:00.000Z",
				failed: ["permission.readonly"],
			});
			await session.prompt("/improve verify");
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("permission.readonly"), "info");
			expect(confirm).not.toHaveBeenCalled();
			expect(faux.state.callCount).toBe(0);
			expect(loadEvaluations(cwd)).toEqual(history);
		} finally {
			session.dispose();
		}
	});

	function saveRetryFailure(model: { provider: string; id: string }, timestamp: string) {
		return saveEvaluation(cwd, { suite: CODING_SUITE, model, timestamp, failed: ["debugging.retry"] });
	}

	it("requires recurring coding guidance, valid arguments and consent before a verification call", async () => {
		const faux = fauxProvider({ provider: "faux-super-verify-gates" });
		const { provider, id } = faux.getModel();
		const model = { provider, id };
		const { session } = await createTestSession(faux);
		const confirm = vi.fn().mockResolvedValue(false);
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), confirm } });
			await session.prompt("/improve verify coding");
			expect(loadEvaluations(cwd)).toEqual([]);
			const first = saveRetryFailure(model, "2026-01-01T00:00:00.000Z");
			await session.prompt("/improve verify coding");
			expect(loadEvaluations(cwd)).toEqual(first);
			const history = saveRetryFailure(model, "2026-01-02T00:00:00.000Z");
			await session.prompt("/improve verify coding extra");
			expect(confirm).not.toHaveBeenCalled();
			expect(faux.state.callCount).toBe(0);

			await session.prompt("/improve verify coding");
			expect(confirm).toHaveBeenCalledTimes(1);
			expect(faux.state.callCount).toBe(0);
			expect(loadEvaluations(cwd)).toEqual(history);
		} finally {
			session.dispose();
		}
	});

	it("confirms and runs one isolated guided coding trial without changing the baseline", async () => {
		const faux = fauxProvider({ provider: "faux-super-verify-coding" });
		const { provider, id } = faux.getModel();
		const model = { provider, id };
		faux.setResponses([
			fauxAssistantMessage("Private conversation reply"),
			fauxAssistantMessage(
				JSON.stringify({
					debugging: "return [...new Map([...transactions].reverse()).values()].reduce((a, b) => a + b, 0);",
				}),
			),
		]);
		const { session } = await createTestSession(faux);
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), confirm, notify } });
			await session.prompt("Private project details");
			saveRetryFailure(model, "2026-01-01T00:00:00.000Z");
			const history = saveRetryFailure(model, "2026-01-02T00:00:00.000Z");
			const guidance = formatCodingReminders(history, model);
			expect(guidance).not.toBe("");
			// Capture systemPrompt before the runtime folds it into a provider system message.
			const stream = vi.spyOn(session.modelRuntime, "streamSimple");
			await session.prompt("/improve verify coding");
			expect(confirm).toHaveBeenCalledTimes(1);
			expect(confirm.mock.calls[0][1]).toContain(guidance);
			expect(stream).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining(model),
				{
					systemPrompt: guidance,
					messages: [{ role: "user", content: CODING_PROMPT, timestamp: expect.any(Number) }],
				},
				expect.objectContaining({ maxTokens: 4096, maxRetries: 0 }),
			);
			expect(faux.state.callCount).toBe(2);
			for (const text of [
				"Regression detected",
				"Recovered targets: debugging.retry",
				"Unresolved targets: none",
				"Passed before: 33/34; after: 6/34",
			]) {
				expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(text), "info");
			}
			expect(session.getLastAssistantText()).toBe("Private conversation reply");
			expect(loadEvaluations(cwd)).toEqual(history);
		} finally {
			session.dispose();
		}
	});

	it("reports recurring coding failures locally and reminds the model only until recovery", async () => {
		const faux = fauxProvider({ provider: "faux-super-lessons" });
		const { provider, id } = faux.getModel();
		const stream = vi.spyOn(faux.provider, "streamSimple");
		faux.setResponses([fauxAssistantMessage("Checked."), fauxAssistantMessage("Rechecked.")]);
		const { session } = await createTestSession(faux);
		const notify = vi.fn();
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify } });
			const evaluation = { suite: CODING_SUITE, model: { provider, id } } as const;
			for (const timestamp of ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"]) {
				saveEvaluation(cwd, { ...evaluation, timestamp, failed: ["debugging.retry"] });
			}
			await session.prompt("/lessons coding");
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("debugging.retry"), "info");
			expect(stream).not.toHaveBeenCalled();

			await session.prompt("Check the implementation.");
			saveEvaluation(cwd, { ...evaluation, timestamp: "2026-01-03T00:00:00.000Z", failed: [] });
			await session.prompt("Check again.");
			const prompts = stream.mock.calls.map(
				([, context]) => context.messages.find((m) => m.role === "system")?.content,
			);
			expect(prompts).toHaveLength(2);
			expect(prompts[0]).toContain("### Coding reminders");
			expect(prompts[1]).toContain("You are **Lyra**");
			expect(prompts[1]).not.toContain("### Coding reminders");
		} finally {
			session.dispose();
		}
	});

	it("keeps corrupt evaluation history out of normal prompts and notifications", async () => {
		const faux = fauxProvider({ provider: "faux-super-lessons-corrupt" });
		const stream = vi.spyOn(faux.provider, "streamSimple");
		faux.setResponses([fauxAssistantMessage("Ready.")]);
		const { session } = await createTestSession(faux);
		const notify = vi.fn();
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify } });
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "evaluations.json"), "private invalid data");
			await session.prompt("Hello");
			expect(session.getLastAssistantText()).toBe("Ready.");
			const { messages } = stream.mock.calls[0][1];
			expect(messages.find((m) => m.role === "system")?.content).not.toContain("### Coding reminders");
			for (const { content } of messages) {
				if (typeof content === "string") {
					expect(content).not.toContain("private invalid data");
				} else {
					for (const part of content) {
						if (part.type === "text") expect(part.text).not.toContain("private invalid data");
					}
				}
			}
			expect(notify).not.toHaveBeenCalled();
		} finally {
			session.dispose();
		}
	});

	it.each([
		["evaluations.json", "check permissions and JSON syntax"],
		["evaluations.json.lock", "remove .pi/evaluations.json.lock if stale"],
	])("reports a broken %s before requesting a paid coding evaluation", async (file, reason) => {
		const faux = fauxProvider({ provider: "faux-super-coding-history" });
		const { session } = await createTestSession(faux);
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), confirm, notify } });
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", file), "private invalid data");
			await session.prompt("/evaluate coding");
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(reason), "error");
			expect(confirm).not.toHaveBeenCalled();
			expect(faux.state.callCount).toBe(0);
		} finally {
			session.dispose();
		}
	});

	it("checks the full coding allowance before confirmation and again if the cap changes", async () => {
		const faux = fauxProvider({
			provider: "faux-super-coding-budget",
			models: [{ id: "priced", cost: { input: 0, output: 10, cacheRead: 0, cacheWrite: 0 } }],
		});
		const { session } = await createTestSession(faux);
		const notify = vi.fn();
		const confirm = vi.fn(async () => {
			await session.prompt("/budget 0.04");
			return true;
		});
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), confirm, notify } });
			// 4096 output tokens alone cost $0.04096.
			await session.prompt("/budget 0.04");
			await session.prompt("/evaluate coding");
			expect(confirm).not.toHaveBeenCalled();
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("remaining session budget"), "warning");
			await session.prompt("/budget 1");
			await session.prompt("/evaluate coding");
			expect(confirm).toHaveBeenCalledExactlyOnceWith(
				"Run coding evaluation?",
				expect.stringMatching(/soft cap.*actual charge may differ/),
				expect.anything(),
			);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("remaining session budget"), "warning");
			expect(faux.state.callCount).toBe(0);
			expect(loadEvaluations(cwd)).toEqual([]);
		} finally {
			session.dispose();
		}
	});

	it("does not call the model or save a declined coding evaluation", async () => {
		const faux = fauxProvider({ provider: "faux-super-coding-decline" });
		const { session } = await createTestSession(faux);
		const confirm = vi.fn().mockResolvedValue(false);
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), confirm } });
			await session.prompt("/evaluate coding");
			expect(confirm).toHaveBeenCalledTimes(1);
			expect(faux.state.callCount).toBe(0);
			expect(loadEvaluations(cwd)).toEqual([]);
		} finally {
			session.dispose();
		}
	});

	it("charges failed coding calls against the budget without saving a score", async () => {
		const faux = fauxProvider({ provider: "faux-super-coding-error" });
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Private provider error" })]);
		// Faux estimates tokens but always reports zero cost. Supply a charge on the completed response.
		const stream = faux.provider.streamSimple;
		vi.spyOn(faux.provider, "streamSimple").mockImplementationOnce((...args) => {
			const response = stream(...args);
			const result = response.result();
			vi.spyOn(response, "result").mockImplementation(async () => {
				const message = await result;
				message.usage.cost.total = 1;
				return message;
			});
			return response;
		});
		const { session } = await createTestSession(faux);
		const notify = vi.fn();
		const confirm = vi.fn().mockResolvedValue(true);
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), confirm, notify } });
			await session.prompt("/budget 1");
			await session.prompt("/evaluate coding");
			expect(notify).toHaveBeenLastCalledWith(
				"Coding evaluation failed: no complete model response. Nothing saved.",
				"error",
			);
			await session.prompt("/evaluate coding");
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Session budget cap reached"), "warning");
			expect(confirm).toHaveBeenCalledTimes(1);
			expect(faux.state.callCount).toBe(1);
			expect(loadEvaluations(cwd)).toEqual([]);
		} finally {
			session.dispose();
		}
	});

	it("reports a storage error instead of announcing a saved evaluation", async () => {
		const faux = fauxProvider({ provider: "faux-super-evaluation-error" });
		const { session } = await createTestSession(faux);
		const notify = vi.fn();
		try {
			await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify } });
			writeFileSync(join(cwd, ".pi"), "not a directory");
			await session.prompt("/evaluate");
			expect(notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("/evaluate failed"), "error");
			expect(faux.state.callCount).toBe(0);
		} finally {
			session.dispose();
		}
	});

	it("renders the one-line status strip and shortcut footer", () => {
		expect(LYRA_VERSION).toBe("1.5.1");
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
			contextTokens: 9500,
			contextWindow: 500000,
			monthReadout: "$12.40/$100",
		});
		expect(lines).toHaveLength(1);
		const plain = lines[0]!.replace(/\x1b\[[0-9;]*m/g, "");
		expect(plain).toContain("/tmp/demo-repo");
		expect(plain).toContain("9.5K / 500K");
		expect(plain).toContain("$12.40/$100");
		expect(plain).not.toContain("██╗");

		const footer = renderLyraFooterLine(fakeTheme, 120, {
			usage,
			cwd: "/tmp/demo-repo",
			gitBranch: "main",
			modelId: "gpt-6.2-sol",
			thinkingLevel: "medium",
		}).replace(/\x1b\[[0-9;]*m/g, "");
		expect(footer).toContain("F1:SHORTCUTS");
		expect(footer).toBe(footer.toUpperCase());
		expect(footer).not.toContain("[gpt-6.2-sol]");
	});

	it("renders a centered idle LYRA wordmark and keeps it off the status strip", () => {
		const themeFor = (mode: "truecolor" | "256color") =>
			({
				getColorMode: () => mode,
				fg: (_token: string, text: string) => text,
				bold: (text: string) => text,
			}) as unknown as Parameters<typeof renderLyraIdleLogoLines>[0];
		const fakeTheme = themeFor("truecolor");
		const colored = renderLyraIdleLogoLines(fakeTheme, 80, `v${LYRA_VERSION} · Grok 4.7 medium`);
		expect(colored.some((line) => line.includes("\x1b[38;2;103;212;232m"))).toBe(true);
		expect(renderLyraIdleLogoLines(themeFor("256color"), 80, "v")[0]).toContain("\x1b[38;5;");

		const idle = colored.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim());
		expect(idle).toContain("█   ▀▄ ▄▀ █▀▀▄ ▄▀█");
		expect(idle).toContain("▀▀▀   █   ▀  ▀ ▀ ▀");
		expect(idle).toContain("PERSONAL AI ENGINEERING AGENT");
		expect(idle).toContain("CREATED BY PISAL HENG");
		expect(idle.at(-1)).toContain(`V${LYRA_VERSION} · GROK 4.7 MEDIUM`);

		const compact = renderLyraIdleLogoLines(fakeTheme, 20, "compact").map((line) =>
			line.replace(/\x1b\[[0-9;]*m/g, "").trim(),
		);
		expect(compact[0]).toBe("█   ▀▄ ▄▀ █▀▀▄ ▄▀█");
		expect(renderLyraIdleLogoLines(fakeTheme, 4, "narrow").join("")).toContain("LYRA");

		const header = renderLyraHeaderLines(fakeTheme, 80, {
			harnessCount: 4,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: 0 },
			cwd: "/tmp/demo-repo",
		});
		expect(header).toHaveLength(1);
		expect(header[0]).not.toContain("██╗");
	});
});
