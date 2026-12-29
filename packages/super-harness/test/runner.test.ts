import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getSystemMessageText,
	InMemoryCredentialStore,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	AgentSession,
	type ModelRegistry,
	ModelRuntime,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unfinishedWorkDisclosure } from "../src/behavior-spec.ts";
import { ProviderHealthTracker } from "../src/failover.ts";
import { GENERAL_SUB_HARNESS, RESEARCH_SUB_HARNESS } from "../src/presets.ts";
import { HarnessRegistry } from "../src/registry.ts";
import {
	adaptThinkingLevel,
	addUsage,
	createEmptyUsage,
	formatContextProfile,
	runSubHarness,
	SubHarnessRunner,
	SubHarnessSessionPool,
} from "../src/runner.ts";
import type { SubHarnessEvent } from "../src/types.ts";

async function createTestModelRuntime(
	faux: ReturnType<typeof fauxProvider>,
	agentDir: string,
	promptTokens?: number[],
): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	registerTestProvider(runtime, faux, promptTokens);
	return runtime;
}

function registerTestProvider(
	runtime: ModelRuntime | ModelRegistry,
	faux: ReturnType<typeof fauxProvider>,
	promptTokens?: number[],
): void {
	const defaultModel = faux.getModel();
	runtime.registerProvider(defaultModel.provider, {
		baseUrl: defaultModel.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		streamSimple: (model, context, options) => {
			const stream = faux.provider.streamSimple(model, context, options);
			if (promptTokens) {
				void stream.result().then(({ usage }) => {
					promptTokens.push(usage.input + usage.cacheRead + usage.cacheWrite);
				});
			}
			return stream;
		},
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
}

function sandboxRead(text: string): ToolDefinition {
	return {
		name: "read",
		label: "Sandbox read",
		description: "Sandbox read",
		parameters: Type.Object({ path: Type.String() }),
		execute: vi.fn(async () => ({ content: [{ type: "text" as const, text }], details: undefined })),
	};
}

function toolTexts(messages: AgentMessage[]): string[] {
	return messages
		.filter((message) => message.role === "toolResult")
		.map((message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
}

describe("SubHarnessRunner", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-super-harness-runner-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("uses the CLI-selected account and only sandbox definitions in each fresh session", async () => {
		writeFileSync(join(cwd, "notes.txt"), "host only");
		writeFileSync(join(cwd, "AGENTS.md"), "untrusted project instructions");
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(join(cwd, ".pi", "APPEND_SYSTEM.md"), "untrusted project prompt");
		const spec = { ...RESEARCH_SUB_HARNESS, tier: undefined, tools: { kind: "allowlist" as const, tools: ["read"] } };
		const runner = new SubHarnessRunner(new HarnessRegistry({ cwd, agentDir, builtins: [spec] }));
		const faux = fauxProvider({ provider: "faux-sandbox-read" });
		const defaultModel = faux.getModel();
		const events: SubHarnessEvent[] = [];
		const onActivity = vi.fn();
		const contexts: TranscriptContext[] = [];
		const keys: (string | undefined)[] = [];
		const sessionPool = new SubHarnessSessionPool();
		const task = { harnessId: spec.id, task: "Read notes", sessionKey: "same" };
		const received: string[][] = [];
		const prompts: string[] = [];
		const declared: string[] = [];
		for (const text of ["first sandbox", "second sandbox"]) {
			const read = sandboxRead(text);
			const selected = new InMemoryCredentialStore();
			await selected.modify(defaultModel.provider, async () => ({ type: "api_key", key: `private-${text}` }));
			faux.setResponses([
				(context, options) => {
					contexts.push(context);
					keys.push(options?.apiKey);
					return fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" });
				},
				(context, options) => {
					contexts.push(context);
					keys.push(options?.apiKey);
					received.push(toolTexts(context.messages));
					for (const message of context.messages) {
						if (message.role !== "system") continue;
						prompts.push(getSystemMessageText(message));
						for (const tool of message.toolsAdded ?? []) declared.push(tool.name);
					}
					return fauxAssistantMessage("Done");
				},
			]);
			const result = await runner.execute(
				{ kind: "single", task },
				{
					cwd,
					agentDir,
					defaultModel,
					accountProvider(pi) {
						pi.on("session_start", async (_, { modelRegistry }) => {
							registerTestProvider(modelRegistry, faux);
							modelRegistry.setAccountStore(() => selected);
							await modelRegistry.refresh({ allowNetwork: false });
						});
					},
					sessionPool,
					sandboxTools: [read, { ...read, name: "write" }],
					onEvent: (event) => events.push(event),
					onActivity,
				},
			);
			expect(result.results[0]).toMatchObject({ kind: "completed", turns: 2 });
			expect(read.execute).toHaveBeenCalledTimes(1);
		}
		expect(sessionPool.size()).toBe(0);
		expect(received).toEqual([["first sandbox"], ["second sandbox"]]);
		expect(declared).toEqual(["read", "read"]);
		expect(prompts).toContainEqual(expect.stringContaining(spec.systemPrompt));
		expect(keys).toEqual([
			"private-first sandbox",
			"private-first sandbox",
			"private-second sandbox",
			"private-second sandbox",
		]);
		expect(JSON.stringify({ contexts, events, activity: onActivity.mock.calls })).not.toContain("private-");
		for (const prompt of prompts) expect(prompt).not.toContain("untrusted project");
	});

	it.each(["load error", "startup error", "host tool"])(
		"fails closed on account hook %s before prompting",
		async (failure) => {
			const faux = fauxProvider({ provider: "faux-sandbox-accounts" });
			const host = sandboxRead("host");
			const events: SubHarnessEvent[] = [];
			const result = await runSubHarness(
				{ ...RESEARCH_SUB_HARNESS, tier: undefined, tools: { kind: "allowlist", tools: ["read"] } },
				"Read",
				{
					cwd,
					agentDir,
					defaultModel: faux.getModel(),
					sandboxTools: [sandboxRead("sandbox")],
					accountProvider(pi) {
						if (failure === "load error") throw new Error("private-credential");
						pi.on("session_start", (_, { modelRegistry }) => {
							registerTestProvider(modelRegistry, faux);
							if (failure === "startup error") throw new Error("private-credential");
							pi.registerTool(host);
						});
					},
					onEvent: (event) => events.push(event),
				},
			);
			expect(result).toMatchObject({
				kind: "failed",
				turns: 0,
				error: expect.stringContaining("Sandbox session initialization failed"),
			});
			expect(events).toEqual([{ kind: "done", result }]);
			expect(JSON.stringify(events)).not.toContain("private-credential");
			expect(faux.state.callCount).toBe(0);
			expect(host.execute).not.toHaveBeenCalled();
		},
	);

	it("keeps sandbox guardrails without writing audit files or executing unlisted host tools", async () => {
		const faux = fauxProvider({ provider: "faux-sandbox-policy" });
		const accountProvider = vi.fn();
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "host.txt", content: "unexpected" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done"),
		]);
		const read = sandboxRead("forbidden");
		const events: SubHarnessEvent[] = [];
		const result = await runSubHarness(
			{
				...RESEARCH_SUB_HARNESS,
				tier: undefined,
				tools: { kind: "allowlist", tools: ["read"] },
				permissionGate: { kind: "ask_first", tools: ["read"] },
			},
			"Read",
			{
				cwd,
				agentDir,
				defaultModel: faux.getModel(),
				modelRuntime: await createTestModelRuntime(faux, agentDir),
				accountProvider,
				sandboxTools: [read],
				onEvent: (event) => events.push(event),
			},
		);
		expect(result).toMatchObject({ kind: "completed", turns: 3 });
		expect(accountProvider).not.toHaveBeenCalled();
		expect(events).toContainEqual(expect.objectContaining({ kind: "tool_blocked", toolName: "read" }));
		expect(read.execute).not.toHaveBeenCalled();
		expect(existsSync(join(cwd, ".pi", "audit.jsonl"))).toBe(false);
		expect(existsSync(join(cwd, "host.txt"))).toBe(false);
	});

	it("rejects missing, duplicate, wildcard and substituted sandbox definitions before prompting", async () => {
		const faux = fauxProvider({ provider: "faux-sandbox-missing" });
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const read = sandboxRead("sandbox");
		const run = (sandboxTools: ToolDefinition[], name = "read") =>
			runSubHarness(
				{ ...RESEARCH_SUB_HARNESS, tier: undefined, tools: { kind: "allowlist", tools: [name] } },
				"Read",
				{ cwd, agentDir, defaultModel: faux.getModel(), modelRuntime, sandboxTools },
			);
		expect((await run([])).kind).toBe("failed");
		expect((await run([read, read])).kind).toBe("failed");
		expect((await run([{ ...read, name: "*" }], "*")).kind).toBe("failed");
		const binding = vi.spyOn(AgentSession.prototype, "getToolDefinition").mockReturnValue(sandboxRead("substituted"));
		try {
			expect(await run([read])).toMatchObject({ kind: "failed", error: expect.stringContaining("binding failed") });
		} finally {
			binding.mockRestore();
		}
		expect(faux.state.callCount).toBe(0);
	});

	it("runs general sub-harness with no tools and custom system prompt", async () => {
		const faux = fauxProvider({ provider: "faux-runner-general" });
		faux.setResponses([fauxAssistantMessage("Here is a concise summary.")]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const events: SubHarnessEvent[] = [];
		const outcome = await runner.execute(
			{ kind: "single", task: { harnessId: "general", task: "Summarize CAP theorem" } },
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
				onEvent: (e) => events.push(e),
			},
		);

		expect(outcome.mode).toBe("single");
		expect(outcome.results).toHaveLength(1);
		if (outcome.results[0].kind === "failed") {
			throw new Error(`Unexpected failure: ${outcome.results[0].error}`);
		}
		expect(outcome.results[0].kind).toBe("completed");
		if (outcome.results[0].kind === "completed") {
			expect(outcome.results[0].output).toBe("Here is a concise summary.");
			expect(outcome.results[0].turns).toBe(1);
		}
		expect(events.some((e) => e.kind === "start" && e.harnessId === "general")).toBe(true);
		expect(events.some((e) => e.kind === "done")).toBe(true);
		// `general` has tools: none, so no tool definitions should be sent to the model.
		expect(faux.state.callCount).toBe(1);
	});

	it("disposes the least recently used idle sessions but never an active prompt", async ({ onTestFinished }) => {
		const faux = fauxProvider({ provider: "faux-pool-limit" });
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		faux.setResponses([
			async () => {
				started.resolve();
				await finish.promise;
				return fauxAssistantMessage("Finished");
			},
			...Array.from({ length: 9 }, () => fauxAssistantMessage("Ready")),
		]);
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const defaultModel = faux.getModel();
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const spec = { ...GENERAL_SUB_HARNESS, tier: undefined };
		const run = (sessionKey: string) =>
			runSubHarness(spec, "Task", { cwd, agentDir, modelRuntime, defaultModel, sessionPool, sessionKey });
		const get = (key: string) => sessionPool.get(spec.id, key, `${defaultModel.provider}/${defaultModel.id}`, cwd);
		const active = run("active");
		await started.promise;
		const busy = get("active");
		try {
			expect.assert(busy);
			const disposeBusy = vi.spyOn(busy, "dispose");
			for (let i = 0; i < 8; i++) expect((await run(String(i))).kind).toBe("completed");
			const oldest = get("0");
			expect.assert(oldest);
			expect((await run("8")).kind).toBe("completed");
			expect(get("1")).toBeUndefined();
			expect(get("0")).toBe(oldest);
			expect(disposeBusy).not.toHaveBeenCalled();
		} finally {
			finish.resolve();
			await active;
		}
		expect(await active).toMatchObject({ kind: "completed", output: "Finished" });
		expect(busy.dispose).toHaveBeenCalledTimes(1);
		expect(sessionPool.size()).toBe(8);
		expect(get("active")).toBeUndefined();
	});

	it("serializes concurrent runs sharing the same warm session key", async ({ onTestFinished }) => {
		const faux = fauxProvider({ provider: "faux-pool-concurrent" });
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const order: string[] = [];
		faux.setResponses([
			async () => {
				order.push("first-start");
				firstStarted.resolve();
				await releaseFirst.promise;
				order.push("first-end");
				return fauxAssistantMessage("First done");
			},
			() => {
				order.push("second-start");
				return fauxAssistantMessage("Second done");
			},
		]);
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const defaultModel = faux.getModel();
		const spec = { ...GENERAL_SUB_HARNESS, tier: undefined };
		const first = runSubHarness(spec, "First", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel,
			sessionPool,
			sessionKey: "shared",
		});
		await firstStarted.promise;
		const second = runSubHarness(spec, "Second", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel,
			sessionPool,
			sessionKey: "shared",
		});
		// Yield a microtask to confirm the second run waits instead of racing.
		await Promise.resolve();
		expect(order).toEqual(["first-start"]);
		releaseFirst.resolve();
		const [r1, r2] = await Promise.all([first, second]);
		expect(r1).toMatchObject({ kind: "completed", output: "First done" });
		expect(r2).toMatchObject({ kind: "completed", output: "Second done" });
		expect(order).toEqual(["first-start", "first-end", "second-start"]);
		expect(sessionPool.size()).toBe(1);
	});

	it("invalidates warm sessions when permissions tighten", async ({ onTestFinished }) => {
		const faux = fauxProvider({ provider: "faux-pool-permissions" });
		faux.setResponses([
			fauxAssistantMessage("Writable ready"),
			fauxAssistantMessage(fauxToolCall("write", { path: "blocked.txt", content: "nope" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Blocked by readonly"),
		]);
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const defaultModel = faux.getModel();
		const baseOptions = { cwd, agentDir, modelRuntime, defaultModel, sessionPool, sessionKey: "perm" };

		const writableSpec = {
			...RESEARCH_SUB_HARNESS,
			tier: undefined,
			tools: { kind: "preset" as const, preset: "coding" as const },
			permissionGate: { kind: "allow_all" as const },
		};
		expect((await runSubHarness(writableSpec, "Init", baseOptions)).kind).toBe("completed");
		const firstSession = sessionPool.get(writableSpec.id, "perm", `${defaultModel.provider}/${defaultModel.id}`, cwd);
		expect.assert(firstSession);
		const disposeFirst = vi.spyOn(firstSession, "dispose");

		const readonlySpec = {
			...writableSpec,
			permissionGate: { kind: "readonly_only" as const },
		};
		const blockedEvents: SubHarnessEvent[] = [];
		const tightened = await runSubHarness(readonlySpec, "Try write", {
			...baseOptions,
			onEvent: (event) => blockedEvents.push(event),
		});
		expect(tightened.kind).toBe("completed");
		expect(disposeFirst).toHaveBeenCalledTimes(1);
		expect(blockedEvents.some((event) => event.kind === "tool_blocked" && event.toolName === "write")).toBe(true);
	});

	it("uses the current confirm callback on warm session reuse", async ({ onTestFinished }) => {
		const faux = fauxProvider({ provider: "faux-pool-confirm" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("First read"),
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Second read"),
		]);
		writeFileSync(join(cwd, "notes.txt"), "hello", "utf-8");
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const defaultModel = faux.getModel();
		const askSpec = {
			...RESEARCH_SUB_HARNESS,
			tier: undefined,
			permissionGate: { kind: "ask_first" as const, tools: ["read"] },
		};
		const confirm1 = vi.fn(async () => true);
		const confirm2 = vi.fn(async () => false);
		const opts = { cwd, agentDir, modelRuntime, defaultModel, sessionPool, sessionKey: "ask-warm" };

		await runSubHarness(askSpec, "Read once", { ...opts, confirm: confirm1 });
		await runSubHarness(askSpec, "Read twice", { ...opts, confirm: confirm2 });
		expect(confirm1).toHaveBeenCalledTimes(1);
		expect(confirm2).toHaveBeenCalledTimes(1);
	});

	it("reports context loss explicitly when revisiting an evicted warm session key", async ({ onTestFinished }) => {
		const faux = fauxProvider({ provider: "faux-pool-evict-notice" });
		faux.setResponses([
			...Array.from({ length: 9 }, () => fauxAssistantMessage("OK")),
			fauxAssistantMessage("Fresh retry"),
		]);
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const defaultModel = faux.getModel();
		const spec = { ...GENERAL_SUB_HARNESS, tier: undefined };
		const notices: string[] = [];
		const run = (sessionKey: string, task = "Task") =>
			runSubHarness(spec, task, {
				cwd,
				agentDir,
				modelRuntime,
				defaultModel,
				sessionPool,
				sessionKey,
				routing: {
					policy: { enabled: false, allowPaid: false, allowCrossProvider: false, models: [] },
					health: new ProviderHealthTracker(),
					remaining: () => ({}),
					notify: (msg) => notices.push(msg),
				},
			});

		for (let i = 0; i < 9; i++) {
			expect((await run(`k${i}`)).kind).toBe("completed");
		}
		expect(faux.state.callCount).toBe(9);

		// k0 was evicted when k8 was added; revisiting k0 must report context loss without calling the model.
		const evictedResult = await run("k0", "Apply the previously agreed changes");
		expect(evictedResult.kind).toBe("failed");
		if (evictedResult.kind === "failed") {
			expect(evictedResult.error).toContain("evicted");
			expect(evictedResult.error).toContain("conversation history was lost");
		}
		expect(notices.some((msg) => msg.includes("evicted"))).toBe(true);
		expect(faux.state.callCount).toBe(9);

		// After reporting, an explicit retry with full context starts fresh.
		const retried = await run("k0", "Full restated context");
		expect(retried).toMatchObject({ kind: "completed", output: "Fresh retry" });
		expect(faux.state.callCount).toBe(10);
	});

	it("detaches a throwing start listener and sends warm guardrail events only to the current worker", async ({
		onTestFinished,
	}) => {
		const faux = fauxProvider({ provider: "faux-pool-listeners" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "notes" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Blocked"),
		]);
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const signal = new AbortController().signal;
		const options = {
			cwd,
			agentDir,
			modelRuntime: await createTestModelRuntime(faux, agentDir),
			defaultModel: faux.getModel(),
			sessionPool,
			sessionKey: "warm",
			signal,
		};
		const spec = {
			...RESEARCH_SUB_HARNESS,
			tier: undefined,
			permissionGate: { kind: "ask_first" as const, tools: ["read"] },
		};
		const stale: SubHarnessEvent[] = [];
		await expect(
			runSubHarness(spec, "First", {
				...options,
				onEvent(event) {
					stale.push(event);
					if (event.kind === "start") throw new Error("Display failed");
				},
			}),
		).rejects.toThrow("Display failed");
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
		const current: SubHarnessEvent[] = [];
		await runSubHarness(spec, "Next", { ...options, onEvent: (event) => current.push(event) });
		expect(current.filter((event) => event.kind === "tool_blocked")).toHaveLength(1);
		expect(stale.map((event) => event.kind)).toEqual(["start"]);
		expect(getEventListeners(signal, "abort")).toHaveLength(0);
	});

	it("sums context totals and keeps independent peaks across profiled and unprofiled runs", () => {
		const usage = createEmptyUsage();
		expect(formatContextProfile(usage)).toBe("");
		addUsage(usage, {
			...createEmptyUsage(),
			peakPromptTokens: 120,
			toolTextChars: 80,
			peakToolTextChars: 40,
			readCalls: 3,
			repeatedReads: 1,
		});
		addUsage(usage, {
			...createEmptyUsage(),
			peakPromptTokens: 90,
			toolTextChars: 150,
			peakToolTextChars: 60,
			readCalls: 4,
			repeatedReads: 2,
		});
		addUsage(usage, createEmptyUsage());
		expect(usage).toMatchObject({
			peakPromptTokens: 120,
			toolTextChars: 230,
			peakToolTextChars: 60,
			readCalls: 7,
			repeatedReads: 3,
		});
		expect(formatContextProfile(usage)).toBe(
			"peak prompt tokens=120, reads=7, repeats=3, tool text chars=230, peak tool text chars=60",
		);
	});

	it("profiles delivered tool text without changing read evidence or retaining private data", async () => {
		const path = "private-notes.txt";
		const first = "private first line";
		const second = "private second line";
		writeFileSync(join(cwd, path), `${first}\n${second}`);
		const range = { path, offset: 1, limit: 1 };
		const ranges = [range, { ...range, offset: 2 }, range, { ...range, limit: 2 }, { ...range, offset: 9 }];
		const faux = fauxProvider({ provider: "faux-runner-profile" });
		const delivered: string[] = [];
		const prompts: number[] = [];
		faux.setResponses([
			fauxAssistantMessage(
				ranges.map((args) => fauxToolCall("read", args)),
				{ stopReason: "toolUse" },
			),
			(context) => {
				delivered.push(...toolTexts(context.messages));
				return fauxAssistantMessage("Evidence preserved.");
			},
		]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir, prompts);
		const events: SubHarnessEvent[] = [];
		const result = await runSubHarness({ ...RESEARCH_SUB_HARNESS, tier: undefined }, "private task", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel: faux.getModel(),
			onEvent: (event) => events.push(event),
		});

		expect(result).toMatchObject({ kind: "completed", output: "Evidence preserved.", turns: 2 });
		expect(events.filter((e) => e.kind === "tool_start").map((e) => e.args)).toEqual(ranges);
		const ends = events.filter((e) => e.kind === "tool_end");
		expect(ends).toHaveLength(ranges.length);
		expect(ends.filter((e) => e.isError)).toHaveLength(1);
		expect(delivered).toEqual([
			expect.stringContaining(first),
			second,
			delivered[0],
			`${first}\n${second}`,
			expect.stringContaining("beyond end of file"),
		]);
		const { usage } = result;
		expect(prompts[0]).toBeGreaterThan(0);
		expect(usage).toMatchObject({
			peakPromptTokens: usage.input + usage.cacheRead + usage.cacheWrite - prompts[0],
			toolTextChars: delivered.reduce((sum, text) => sum + text.length, 0),
			peakToolTextChars: Math.max(...delivered.map((text) => text.length)),
			readCalls: 4,
			repeatedReads: 1,
		});
		expect(Object.values(usage).every(Number.isFinite)).toBe(true);
		expect(formatContextProfile(usage)).not.toContain("private");
	});

	it("shortens identical reads only in model context, not history or usage", async ({ onTestFinished }) => {
		const path = "notes.txt";
		const original = "evidence".repeat(500);
		const changed = "revision".repeat(500);
		const marker = "[Same displayed text as the previous successful read of this path and range.]";
		writeFileSync(join(cwd, path), original);
		const faux = fauxProvider({ provider: "faux-runner-read-context" });
		const read = () => fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" });
		const prompts: string[][] = [];
		faux.setResponses([
			read(),
			(context) => {
				prompts.push(toolTexts(context.messages));
				return read();
			},
			(context) => {
				prompts.push(toolTexts(context.messages));
				writeFileSync(join(cwd, path), changed);
				return read();
			},
			(context) => {
				prompts.push(toolTexts(context.messages));
				return fauxAssistantMessage("Done.");
			},
		]);
		const sessionPool = new SubHarnessSessionPool();
		onTestFinished(() => sessionPool.disposeAll());
		const defaultModel = faux.getModel();
		const events: SubHarnessEvent[] = [];
		const result = await runSubHarness({ ...RESEARCH_SUB_HARNESS, tier: undefined }, "Read notes", {
			cwd,
			agentDir,
			modelRuntime: await createTestModelRuntime(faux, agentDir),
			defaultModel,
			sessionPool,
			sessionKey: "notes",
			onEvent: (event) => events.push(event),
		});

		expect(result).toMatchObject({
			kind: "completed",
			turns: 4,
			usage: { readCalls: 3, repeatedReads: 2, toolTextChars: 12000, peakToolTextChars: 4000 },
		});
		const ends = events.filter((event) => event.kind === "tool_end");
		expect(ends).toHaveLength(3);
		for (const end of ends) expect(end).toMatchObject({ toolName: "read", isError: false });
		expect(prompts).toEqual([[original], [original, marker], [original, marker, changed]]);
		const session = sessionPool.get(
			RESEARCH_SUB_HARNESS.id,
			"notes",
			`${defaultModel.provider}/${defaultModel.id}`,
			cwd,
		);
		expect.assert(session);
		const raw = toolTexts(session.messages);
		expect(raw).toEqual([original, original, changed]);
		const chars = (texts: string[]) => texts.reduce((sum, text) => sum + text.length, 0);
		expect(chars(raw) - chars(prompts[2])).toBe(3923);
	});

	it("keeps prompt and read totals without replaying a tool-using task", async () => {
		const text = "evidence".repeat(500);
		writeFileSync(join(cwd, "notes.txt"), text);
		const primary = fauxProvider({ provider: "faux-profile-primary" });
		const fallback = fauxProvider({ provider: "faux-profile-fallback" });
		const read = () => fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" });
		primary.setResponses([
			read(),
			read(),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 429" }),
		]);
		fallback.setResponses([read(), fauxAssistantMessage("Recovered.")]);
		const prompts: number[] = [];
		const modelRuntime = await createTestModelRuntime(primary, agentDir, prompts);
		registerTestProvider(modelRuntime, fallback, prompts);
		const result = await runSubHarness({ ...RESEARCH_SUB_HARNESS, tier: undefined }, "Read notes", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel: primary.getModel(),
			fallbackPolicy: {
				enabled: true,
				allowPaid: true,
				allowCrossProvider: true,
				models: ["faux-profile-fallback/faux-1"],
			},
		});
		expect(prompts).toHaveLength(3);
		expect(fallback.state.callCount).toBe(0);
		expect(result.usage.peakPromptTokens).toBe(Math.max(...prompts));
		expect(result).toMatchObject({
			kind: "failed",
			usage: { readCalls: 2, repeatedReads: 1, toolTextChars: 2 * text.length, peakToolTextChars: text.length },
		});
	});

	it("honors standalone native retries and provider settings when fallback is off", async () => {
		const faux = fauxProvider({ provider: "faux-native" });
		const retries: (number | undefined)[] = [];
		faux.setResponses([
			(_, opts) => {
				retries.push(opts?.maxRetries);
				return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" });
			},
			fauxAssistantMessage("Recovered"),
		]);
		const result = await runSubHarness({ ...GENERAL_SUB_HARNESS, tier: undefined }, "Summarize", {
			cwd,
			agentDir,
			modelRuntime: await createTestModelRuntime(faux, agentDir),
			defaultModel: faux.getModel(),
			settingsManager: SettingsManager.inMemory({
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, provider: { maxRetries: 4 } },
			}),
		});
		expect(retries).toEqual([4]);
		expect(result).toMatchObject({ kind: "completed", output: "Recovered" });
	});

	it.each([{ maxTotalTokens: 25000 }, { maxCostUsd: 0.025 }])(
		"reserves shared replacement capacity across parallel children: %o",
		async (budget) => {
			const primary = fauxProvider({ provider: "faux-parallel-primary" });
			const fallback = fauxProvider({
				provider: "faux-parallel-fallback",
				models: [{ id: "backup", cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }],
			});
			const fail = fauxAssistantMessage([], { stopReason: "error", errorMessage: "503" });
			primary.setResponses([fail, fail]);
			fallback.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			const modelRuntime = await createTestModelRuntime(primary, agentDir);
			registerTestProvider(modelRuntime, fallback);
			const runner = new SubHarnessRunner(new HarnessRegistry({ cwd, agentDir }));
			const options = {
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: primary.getModel(),
				routing: {
					policy: {
						enabled: true,
						allowPaid: true,
						allowCrossProvider: true,
						models: ["faux-parallel-fallback/backup"],
					},
					health: new ProviderHealthTracker(),
					remaining: () => budget,
					notify: () => {},
				},
			};
			const task = { harnessId: "general", task: "Summarize" };
			const outcome = await runner.execute({ kind: "parallel", tasks: [task, task] }, options);
			expect(fallback.state.callCount).toBe(1);
			expect(outcome.results.filter((result) => result.kind === "completed")).toHaveLength(1);
			await runner.execute({ kind: "single", task }, options);
			expect(fallback.state.callCount).toBe(2);
		},
	);

	it("counts the failed provider's tokens against the live fallback budget", async () => {
		const primary = fauxProvider({ provider: "faux-primary" });
		const fallback = fauxProvider({ provider: "faux-fallback" });
		// The failed response is billed, but there is not enough room left for the fallback.
		const text = "x".repeat(4000);
		primary.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "HTTP 429" })]);
		fallback.setResponses([fauxAssistantMessage(text)]);
		const modelRuntime = await createTestModelRuntime(primary, agentDir);
		registerTestProvider(modelRuntime, fallback);
		const maxTotalTokens = 100;
		const result = await runSubHarness(
			{ ...GENERAL_SUB_HARNESS, tier: undefined, tokenBudget: { maxTotalTokens } },
			"Summarize",
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: primary.getModel(),
				fallbackPolicy: {
					enabled: true,
					allowPaid: true,
					allowCrossProvider: true,
					models: ["faux-fallback/faux-1"],
				},
			},
		);

		expect(fallback.state.callCount).toBe(0);
		expect(result.usage.output).toBe(0);
		expect(result.usage.peakPromptTokens).toBeGreaterThan(0);
		expect(result).toMatchObject({
			kind: "failed",
			turns: 1,
			error:
				`Sub-harness "general": Token budget exceeded (${result.usage.totalTokens} > ${maxTotalTokens} tokens); ` +
				`cumulative usage: input=${result.usage.input}, output=0, cache reads=${result.usage.cacheRead}, ` +
				`cache writes=${result.usage.cacheWrite}, cost=$${result.usage.cost}; current attempt turns=1; ` +
				`${formatContextProfile(result.usage)}. ${unfinishedWorkDisclosure()}`,
		});
	});

	it("does not mistake a local 429-token limit for a provider rate limit", async () => {
		const faux = fauxProvider({ provider: "faux-local-budget" });
		faux.setResponses([fauxAssistantMessage("x".repeat(2000))]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const providerHealth = new ProviderHealthTracker();
		const defaultModel = faux.getModel();
		const result = await runSubHarness(
			{ ...GENERAL_SUB_HARNESS, tier: undefined, tokenBudget: { maxTotalTokens: 429 } },
			"Summarize",
			{ cwd, agentDir, modelRuntime, defaultModel, providerHealth },
		);

		expect(result).toMatchObject({ kind: "failed", error: expect.stringContaining("Token budget exceeded") });
		expect(providerHealth.isAvailable(defaultModel.provider)).toBe(true);
	});

	it("runs research sub-harness with read-only tools", async () => {
		writeFileSync(join(cwd, "notes.txt"), "hello from notes\n", "utf-8");

		const faux = fauxProvider({ provider: "faux-runner-research" });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "notes.txt" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("notes.txt contains: hello from notes"),
		]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const toolStarts: string[] = [];
		const outcome = await runner.execute(
			{ kind: "single", task: { harnessId: "research", task: "Read notes.txt" } },
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
				onEvent: (e) => {
					if (e.kind === "tool_start") toolStarts.push(e.toolName);
				},
			},
		);

		expect(toolStarts).toEqual(["read"]);
		expect(outcome.results[0].kind).toBe("completed");
		if (outcome.results[0].kind === "completed") {
			expect(outcome.results[0].output).toContain("hello from notes");
			expect(outcome.results[0].turns).toBe(2);
		}
	});

	it("executes chain mode with {previous} substitution and stops on failure", async () => {
		const faux = fauxProvider({ provider: "faux-runner-chain" });
		faux.setResponses([
			fauxAssistantMessage("STEP1_OUTPUT"),
			(context) => {
				const lastUser = context.messages.findLast((m) => m.role === "user");
				const text =
					lastUser && typeof lastUser.content === "string"
						? lastUser.content
						: Array.isArray(lastUser?.content)
							? lastUser.content
									.filter((p): p is { type: "text"; text: string } => p.type === "text")
									.map((p) => p.text)
									.join("\n")
							: "";
				return fauxAssistantMessage(`RECEIVED:${text}`);
			},
		]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const outcome = await runner.execute(
			{
				kind: "chain",
				steps: [
					{ harnessId: "general", task: "Produce step 1" },
					{ harnessId: "general", task: "Consume {previous}" },
				],
			},
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
			},
		);

		expect(outcome.mode).toBe("chain");
		expect(outcome.results).toHaveLength(2);
		expect(outcome.results[1].kind).toBe("completed");
		if (outcome.results[1].kind === "completed") {
			expect(outcome.results[1].output).toBe("RECEIVED:Consume STEP1_OUTPUT");
		}
	});

	it("stops a two-phase chain without replay when a completed worker reports uncertain shell effects", async () => {
		const spec = {
			...GENERAL_SUB_HARNESS,
			tier: undefined,
			tools: { kind: "allowlist" as const, tools: ["bash"] },
			permissionGate: { kind: "allow_all" as const },
		};
		const runner = new SubHarnessRunner(new HarnessRegistry({ cwd, agentDir, builtins: [spec] }));
		const bash: ToolDefinition = {
			name: "bash",
			label: "Sandbox shell",
			description: "Simulate an interrupted command",
			parameters: Type.Object({ command: Type.String() }),
			execute: vi.fn(async () => {
				throw new Error("Command timed out");
			}),
		};
		const faux = fauxProvider({ provider: "faux-chain-interrupted" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "apply" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done"),
			fauxAssistantMessage("Unexpected continuation"),
		]);
		const events: SubHarnessEvent[] = [];
		const outcome = await runner.execute(
			{
				kind: "chain",
				steps: [
					{ harnessId: spec.id, task: "Apply", maxRetries: 2 },
					{ harnessId: spec.id, task: "Publish {previous}" },
				],
			},
			{
				cwd,
				agentDir,
				defaultModel: faux.getModel(),
				modelRuntime: await createTestModelRuntime(faux, agentDir),
				sandboxTools: [bash],
				onEvent: (event) => events.push(event),
			},
		);
		expect(outcome).toMatchObject({
			uncertainEffects: true,
			results: [{ kind: "completed", task: "Apply", attempts: 1, uncertainEffects: true }],
		});
		expect(events.filter((event) => event.kind === "done")).toMatchObject([{ result: { uncertainEffects: true } }]);
		expect(bash.execute).toHaveBeenCalledTimes(1);
		expect(faux.state.callCount).toBe(2);
	});

	it("raises inherited reasoning one step only for high-cost work", () => {
		expect(adaptThinkingLevel("Format the label", "low")).toEqual({ level: "low", task: "Format the label" });
		const raised = adaptThinkingLevel("Add a schema migration", "medium");
		expect(raised.level).toBe("high");
		expect(raised.task).toContain("medium -> high");
		expect(adaptThinkingLevel("Rotate a credential", "xhigh").level).toBe("xhigh");
		expect(adaptThinkingLevel("Thinking: low\nChange the API", "high").level).toBe("low");
	});

	it("does not raise a specialist with an explicit thinking level", async () => {
		const faux = fauxProvider({ provider: "faux-runner-thinking" });
		let prompt = "";
		faux.setResponses([
			(context) => {
				prompt = context.messages
					.filter((message) => message.role === "user")
					.map((message) =>
						typeof message.content === "string"
							? message.content
							: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
					)
					.join("\n");
				return fauxAssistantMessage("Done.");
			},
		]);
		await runSubHarness({ ...GENERAL_SUB_HARNESS, thinkingLevel: "low" }, "Change the API", {
			cwd,
			agentDir,
			modelRuntime: await createTestModelRuntime(faux, agentDir),
			defaultModel: faux.getModel(),
			defaultThinkingLevel: "medium",
		});
		expect(prompt).toBe("Change the API");
	});

	it("executes parallel mode and preserves task order", async () => {
		const faux = fauxProvider({ provider: "faux-runner-parallel" });
		faux.setResponses([fauxAssistantMessage("alpha"), fauxAssistantMessage("beta"), fauxAssistantMessage("gamma")]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const outcome = await runner.execute(
			{
				kind: "parallel",
				concurrency: 2,
				tasks: [
					{ harnessId: "general", task: "Task 1" },
					{ harnessId: "general", task: "Task 2" },
					{ harnessId: "general", task: "Task 3" },
				],
			},
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: faux.getModel(),
				settingsManager: SettingsManager.inMemory(),
			},
		);

		expect(outcome.mode).toBe("parallel");
		expect(outcome.results).toHaveLength(3);
		expect(outcome.results.every((r) => r.kind === "completed")).toBe(true);
	});

	it("returns aborted immediately when AbortSignal is already aborted", async () => {
		const registry = new HarnessRegistry({ cwd, agentDir });
		const spec = registry.get("general");
		expect(spec).toBeDefined();
		if (!spec) return;

		const controller = new AbortController();
		controller.abort();

		const result = await runSubHarness(spec, "Should not run", {
			cwd,
			agentDir,
			signal: controller.signal,
		});
		expect(result.kind).toBe("aborted");
		expect(result.turns).toBe(0);
	});

	it("does not auto-select a same-provider fast sibling model for tier: fast when LYRA_MODEL_FAST is unset", async () => {
		const faux = fauxProvider({
			provider: "faux-runner-fast-tier",
			models: [
				{ id: "pro-model", name: "Pro Model", cost: { input: 10, output: 30, cacheRead: 1, cacheWrite: 2 } },
				{ id: "pro-model-mini", name: "Pro Mini", cost: { input: 1, output: 3, cacheRead: 0.1, cacheWrite: 0.2 } },
			],
		});
		faux.setResponses([fauxAssistantMessage("Fast answer.")]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const outcome = await runner.execute(
			{ kind: "single", task: { harnessId: "general", task: "Quick question" } },
			{
				cwd,
				agentDir,
				modelRuntime,
				defaultModel: faux.getModel("pro-model"),
				settingsManager: SettingsManager.inMemory(),
			},
		);

		expect(outcome.results[0].kind).toBe("completed");
		if (outcome.results[0].kind === "completed") {
			expect(outcome.results[0].model).toBe("faux-runner-fast-tier/pro-model");
		}
	});

	it("returns failed result for unknown harness ID", async () => {
		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);

		const outcome = await runner.execute({
			kind: "single",
			task: { harnessId: "does-not-exist", task: "Hello" },
		});
		expect(outcome.results[0].kind).toBe("failed");
		if (outcome.results[0].kind === "failed") {
			expect(outcome.results[0].error).toContain("Unknown sub-harness");
		}
	});
});
