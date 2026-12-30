/** Offline SDK requests: real session loop and auth resolution, simulated providers only. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	type FetchFunction,
	fauxAssistantMessage,
	fauxProvider,
	fauxThinking,
	fauxToolCall,
	hasApi,
	normalizeContext,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ProviderAccounts } from "../src/account-store.ts";
import { pooledCodexProvider } from "../src/codex-provider.ts";
import { createSuperHarnessExtension } from "../src/extension.ts";
import {
	classifyProviderError,
	loadFallbackPolicy,
	ProviderHealthTracker,
	resolveFailoverModel,
} from "../src/failover.ts";
import { pinRouting, routeRequests } from "../src/routing.ts";

const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
const approved = { models: ["second/backup"], enabled: true, allowPaid: true, allowCrossProvider: true };
const failure = (errorMessage: string) => fauxAssistantMessage([], { stopReason: "error", errorMessage });
let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "lyra-routing-"));
	for (const key of [
		"FALLBACK_MODELS",
		"FALLBACK_ENABLED",
		"FALLBACK_ALLOW_PAID",
		"FALLBACK_ALLOW_CROSS_PROVIDER",
		"DISABLE_FAST_FALLBACK",
		"MODEL_FAST",
		"MODEL_DEEP",
		"MODEL_BALANCED",
		"MAX_TOKENS",
		"MAX_COST_USD",
	])
		vi.stubEnv(`LYRA_${key}`, undefined);
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(dir, { recursive: true, force: true });
});

async function providers() {
	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const primary = fauxProvider({
		provider: "first",
		models: [
			{ id: "main", cost },
			{ id: "sibling", cost },
		],
	});
	const secondary = fauxProvider({ provider: "second", models: [{ id: "backup", cost }] });
	const calls: { id: string; context: TranscriptContext; options?: SimpleStreamOptions }[] = [];
	for (const fake of [primary, secondary]) {
		const m = fake.getModel();
		runtime.registerProvider(m.provider, {
			api: fake.api,
			baseUrl: m.baseUrl,
			apiKey: `fake-${m.provider}`,
			models: fake.models.map(({ id, name, input, reasoning, cost, contextWindow, maxTokens }) => ({
				id,
				name,
				input,
				reasoning,
				cost,
				contextWindow,
				maxTokens,
			})),
			streamSimple(model, context, options) {
				calls.push({ id: model.id, context, options });
				return fake.provider.streamSimple(model, context, options);
			},
		});
	}
	return { runtime, primary, secondary, calls };
}

async function setup() {
	const group = await providers();
	const { primary, runtime: modelRuntime } = group;
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager,
		noExtensions: true,
		noPromptTemplates: true,
		noThemes: true,
		noSkills: true,
		extensionFactories: [createSuperHarnessExtension({ agentDir: dir, modelRuntime, settingsManager })],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime,
		settingsManager,
		model: primary.getModel(),
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(dir),
		noTools: "builtin",
	});
	const notify = vi.fn();
	await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), notify } });
	const enable = async () => {
		for (const command of ["order second/backup", "paid on", "cross-provider on", "on"])
			await session.prompt(`/fallback ${command}`);
	};
	return { ...group, session, notify, enable };
}

describe("session request routing", () => {
	it("uses exactly one normal request, reroutes only the failed request, then skips the cooling model", async () => {
		const { primary, secondary, calls, session, notify, enable } = await setup();
		onTestFinished(() => session.dispose());
		await enable();
		await session.prompt("/health");
		expect(calls).toHaveLength(0);
		primary.setResponses([fauxAssistantMessage("ok"), failure("HTTP 429 private-provider-detail")]);
		secondary.setResponses([fauxAssistantMessage("recovered"), fauxAssistantMessage("still available")]);
		await session.prompt("first prompt");
		expect(calls.map((c) => c.id)).toEqual(["main"]);
		await session.prompt("second prompt");
		expect(session.getLastAssistantText()).toBe("recovered");
		expect(calls[1].context.messages).toBe(calls[2].context.messages);
		expect(calls[2].options).toMatchObject({ apiKey: "fake-second", maxRetries: 0, disableContinuation: true });
		expect(session.model?.id).toBe("main");
		expect(session.messages.filter((m) => m.role === "assistant")).toHaveLength(2);
		await session.prompt("/health");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("first (active): cooldown"), "info");
		expect(notify.mock.calls.flat().join(" ")).not.toContain("private-provider-detail");
		await session.prompt("third prompt");
		expect(calls.map((c) => c.id)).toEqual(["main", "main", "backup", "backup"]);
		await session.prompt("/fallback off");
		primary.setResponses([fauxAssistantMessage("back")]);
		await session.prompt("fourth prompt");
		expect(session.getLastAssistantText()).toBe("back");
	});

	it("uses the first eligible sibling for an empty response and honors reset", async () => {
		const { primary, calls, session, notify } = await setup();
		onTestFinished(() => session.dispose());
		for (const command of ["order second/backup, first/sibling", "paid on", "on"])
			await session.prompt(`/fallback ${command}`);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Order: second/backup -> first/sibling"), "info");
		primary.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 429" }),
			fauxAssistantMessage("sibling answer"),
			fauxAssistantMessage("reset"),
		]);
		await session.prompt("hello");
		expect(calls.map((c) => c.id)).toEqual(["main", "sibling"]);
		await session.prompt("/providers");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("cooling: main"), "info");
		await session.prompt("/health reset");
		await session.prompt("again");
		expect(calls.map((c) => c.id)).toEqual(["main", "sibling", "main"]);
	});

	it("rejects a bare cross-provider ID without replacing the previous order", async () => {
		const { session, notify, primary, calls } = await setup();
		onTestFinished(() => session.dispose());
		for (const command of ["order first/sibling", "paid on", "cross-provider on", "on", "order first/main,backup"])
			await session.prompt(`/fallback ${command}`);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Order unchanged"), "warning");
		primary.setResponses([failure("HTTP 429"), fauxAssistantMessage("sibling answer")]);
		await session.prompt("hello");
		expect(calls.map((c) => c.id)).toEqual(["main", "sibling"]);
	});

	it.each(["tokens 1000", "0.0001"])("respects the remaining session budget %s", async (cap) => {
		const { primary, calls, session, enable } = await setup();
		onTestFinished(() => session.dispose());
		await enable();
		await session.prompt(`/budget ${cap}`);
		primary.setResponses([failure("503")]);
		await session.prompt("private");
		expect(calls.map((c) => c.id)).toEqual(["main"]);
	});

	it("stops after a failed replacement despite Pi retries and does not touch direct SDK calls", async () => {
		const { primary, secondary, calls, session, enable, runtime } = await setup();
		onTestFinished(() => session.dispose());
		await enable();
		primary.setResponses([failure("503"), failure("429")]);
		secondary.setResponses([failure("502 bad gateway")]);
		await session.prompt("question");
		expect(calls.map((c) => c.id)).toEqual(["main", "backup"]);
		expect(session.messages.at(-1)).toMatchObject({
			stopReason: "error",
			model: "backup",
			errorMessage: "502 bad gateway",
		});
		await runtime.completeSimple(primary.getModel(), { messages: [] });
		expect(calls.map((c) => c.id)).toEqual(["main", "backup", "main"]);
	});

	it.each(["order second/backup", "on", "paid on", "cross-provider on", "off"])(
		"requires all independent permissions (missing %s)",
		async (missing) => {
			const { primary, calls, session } = await setup();
			onTestFinished(() => session.dispose());
			for (const command of ["order second/backup", "on", "paid on", "cross-provider on"])
				if (command !== missing) await session.prompt(`/fallback ${command}`);
			if (missing === "off") await session.prompt("/fallback off");
			primary.setResponses([failure("insufficient_quota")]);
			await session.prompt("private context");
			expect(calls.map((c) => c.id)).toEqual(["main"]);
		},
	);

	it.each([
		fauxAssistantMessage("started", { stopReason: "error", errorMessage: "429" }),
		fauxAssistantMessage(fauxThinking("thought"), { stopReason: "error", errorMessage: "503" }),
		fauxAssistantMessage(fauxToolCall("read", { path: "notes" }), { stopReason: "error", errorMessage: "503" }),
		fauxAssistantMessage([], { stopReason: "aborted", errorMessage: "503" }),
		failure("429 content_filter refusal"),
		failure("401 invalid API key"),
		failure("403 rate limit exceeded"),
		failure("Credential store read failed for openai-codex: fetch failed"),
		failure("OAuth refresh failed for openai-codex: HTTP 503"),
		failure("fetch failed: Unsafe account storage"),
		failure("request size 429 bytes, maximum 500 bytes"),
		fauxAssistantMessage("started", { stopReason: "error", errorMessage: paused(Date.now() + 60_000) }),
		failure("context length exceeded"),
	])("never switches or retries after output, refusal, abort or permanent errors: %s", async (message) => {
		const { primary, calls, session, enable } = await setup();
		onTestFinished(() => session.dispose());
		await enable();
		primary.setResponses([message]);
		await session.prompt("private context");
		expect(calls.map((c) => c.id)).toEqual(["main"]);
	});

	it("shares policy with a child without replaying a parent tool", async () => {
		const { primary, secondary, calls, session, enable } = await setup();
		onTestFinished(() => session.dispose());
		await enable();
		primary.setResponses([
			fauxAssistantMessage(fauxToolCall("invoke_harness", { harnessId: "general", task: "summarize" }), {
				stopReason: "toolUse",
			}),
			failure("503"),
			failure("429"),
		]);
		secondary.setResponses([fauxAssistantMessage("child answer")]);
		await session.prompt("delegate");
		expect(calls.map((c) => c.id)).toEqual(["main", "main", "backup", "main"]);
		expect(calls[1].context.messages).toBe(calls[2].context.messages);
		expect(calls[3].context.messages.some((m) => m.role === "toolResult")).toBe(true);
	});
});

function paused(reset: number) {
	return `Codex account paused. Earliest reset: ${new Date(reset).toISOString()}. Review prior tool effects before continuing.`;
}

describe("Codex quota routing", () => {
	it("uses one approved replacement after the last pooled 429 and cools all Codex models until the stored reset", async () => {
		const { runtime, secondary, calls } = await providers();
		const pool = new ProviderAccounts(dir);
		await pool.add({
			type: "oauth",
			accountId: "fixture",
			access: "unused",
			refresh: "unused",
			expires: Date.now() + 3600000,
		});
		const provider = pooledCodexProvider(pool, openaiCodexProvider());
		const source = provider.getModels()[0];
		const reset = Math.floor(Date.now() / 1000) * 1000 + 400 * 60_000;
		const fetch = vi
			.fn<FetchFunction>()
			.mockResolvedValueOnce(
				Response.json(
					{ error: { type: "usage_limit_reached", resets_in_seconds: 120 } },
					{ status: 429, headers: { "Retry-After": new Date(reset).toUTCString() } },
				),
			);
		vi.stubGlobal("fetch", fetch);
		const registry = new ModelRegistry(runtime);
		const { reasoning, input, maxTokens, contextWindow } = source;
		vi.spyOn(registry, "getAvailable").mockReturnValue([
			{ ...secondary.getModel(), reasoning, input, maxTokens, contextWindow },
		]);
		secondary.setResponses([fauxAssistantMessage("recovered")]);
		const health = new ProviderHealthTracker();
		const route = routeRequests(
			registry,
			{ policy: approved, health, remaining: () => ({}), notify: vi.fn() },
			{ blocked: () => false, charge: vi.fn(), terminal: vi.fn() },
		);
		const context = normalizeContext({ messages: [] });
		const result = await route(source, context, {}, (model, options) =>
			hasApi(model, "openai-codex-responses")
				? provider.streamSimple(model, context, options)
				: runtime.streamSimple(model, context, options),
		).result();
		expect(fetch).toHaveBeenCalledOnce();
		expect((await pool.summary()).accounts[0].until).toBe(reset);
		expect(result.model).toBe("backup");
		expect(calls.map((call) => call.id)).toEqual(["backup"]);
		expect(health.isAvailable(source.provider, reset - 1, "sibling")).toBe(false);
		expect(health.isAvailable(source.provider, reset, source.id)).toBe(true);
	});

	it("accepts wrapped pauses with a future reset only, never account or authentication failures", () => {
		const now = Date.UTC(2026, 1, 1);
		const message = paused(now + 30 * 60_000);
		expect(
			classifyProviderError(`Provider error: quota exceeded: ${message}`, undefined, undefined, now),
		).toMatchObject({
			kind: "cooldown",
			retryAfterMs: 30 * 60_000,
		});
		expect(classifyProviderError(paused(Date.UTC(2099, 1, 1)), undefined, undefined, now)).toMatchObject({
			kind: "cooldown",
			retryAfterMs: 7 * 24 * 60 * 60_000,
		});
		for (const error of [
			paused(now),
			"Codex account paused.",
			message.replace(new Date(now + 30 * 60_000).toISOString(), "invalid"),
			"Lost account lock",
			"Codex account unavailable. Review /accounts.",
			"Invalid Codex refresh",
			"Unreadable account storage",
		]) {
			expect(classifyProviderError(`fetch failed: ${error}`, undefined, undefined, now).kind).toBe("none");
		}
		expect(classifyProviderError(message, 401, undefined, now).kind).toBe("none");
	});

	it.each([
		"billing_hard_limit",
		"credit balance is too low",
		"out of budget",
		"payment required",
		"usage_not_included",
	])("keeps %s exhausted despite a timed usage limit", (signal) => {
		expect(classifyProviderError(`${signal}: usage limit reached`, 429, { "Retry-After": "60" })).toEqual({
			kind: "exhausted",
			reason: "quota",
		});
	});

	it("honors friendly Codex delays and Retry-After without interpreting counts as HTTP statuses", () => {
		const limit = "You have hit your ChatGPT usage limit (plus plan).";
		for (const delay of ["Try again in ~400 min.", "Try again in 400 minutes."]) {
			expect(classifyProviderError(`${limit} ${delay}`, 429)).toMatchObject({
				kind: "cooldown",
				retryAfterMs: 400 * 60_000,
			});
		}
		expect(classifyProviderError(limit, 429, { "retry-after": "7200" })).toMatchObject({
			kind: "cooldown",
			retryAfterMs: 7_200_000,
		});
		for (const message of ["429 tokens used", "received 500 bytes", "item 402 failed", "job 503 failed"]) {
			expect(classifyProviderError(message).kind).toBe("none");
		}
		expect(classifyProviderError("HTTP 400: server error").kind).toBe("none");
		expect(classifyProviderError("HTTP 500").kind).toBe("cooldown");
		expect(classifyProviderError("API error (429): busy").kind).toBe("cooldown");
		expect(classifyProviderError("usage_limit_reached", 429, { "Retry-After-Ms": "3400" })).toMatchObject({
			kind: "cooldown",
			retryAfterMs: 3400,
		});
	});
});

describe("fallback guard", () => {
	it("does not infer a provider for a unique bare sibling ID", async () => {
		const { runtime, primary, calls } = await providers();
		const route = routeRequests(
			new ModelRegistry(runtime),
			{
				policy: { ...approved, models: ["sibling"] },
				health: new ProviderHealthTracker(),
				remaining: () => ({}),
				notify: vi.fn(),
			},
			{ blocked: () => false, charge: vi.fn(), terminal: vi.fn() },
		);
		primary.setResponses([failure("503"), fauxAssistantMessage("unexpected")]);
		const context = normalizeContext({ messages: [] });
		await route(primary.getModel(), context, {}, (model, opts) =>
			runtime.streamSimple(model, context, opts),
		).result();
		expect(calls.map(({ id }) => id)).toEqual(["main"]);
	});

	it("pins the physical Anthropic request without losing budget callbacks or changing the parent", async () => {
		const { runtime, primary } = await providers();
		const source = {
			...primary.getModel(),
			api: "anthropic-messages" as const,
			compat: { allowedFallbackModels: [{ provider: "second", model: "backup", cost }] },
		};
		const parent = {
			policy: approved,
			health: new ProviderHealthTracker(),
			remaining: vi.fn(),
			reserve: vi.fn(),
			notify: vi.fn(),
		};
		const pinned = pinRouting(parent);
		expect(pinned.remaining).toBe(parent.remaining);
		expect(pinned.reserve).toBe(parent.reserve);
		expect(parent.policy.enabled).toBe(true);
		const route = routeRequests(new ModelRegistry(runtime), pinned, {
			blocked: () => false,
			charge: vi.fn(),
			terminal: vi.fn(),
		});
		const calls: string[] = [];
		await route(source, normalizeContext({ messages: [] }), {}, (model) => {
			calls.push(model.provider);
			expect(model).toMatchObject({ id: source.id, compat: { allowedFallbackModels: [] } });
			const events = createAssistantMessageEventStream();
			events.push({ type: "error", reason: "error", error: failure("503") });
			return events;
		}).result();
		expect(calls).toEqual([source.provider]);
		expect(source.compat.allowedFallbackModels).toHaveLength(1);
		expect(parent.health.isAvailable(source.provider)).toBe(false);
	});

	it("returns the native Anthropic stream and retry options unchanged while observing disabled health", async () => {
		const { runtime, primary } = await providers();
		const source = {
			...primary.getModel(),
			api: "anthropic-messages" as const,
			compat: { allowedFallbackModels: [{ provider: "first", model: "sibling", cost }] },
		};
		const health = new ProviderHealthTracker();
		const terminal = vi.fn();
		const route = routeRequests(
			new ModelRegistry(runtime),
			{ policy: { ...approved, enabled: false }, health, remaining: vi.fn(), notify: vi.fn() },
			{ blocked: () => true, charge: vi.fn(), terminal },
		);
		const native = createAssistantMessageEventStream();
		const result = route(source, normalizeContext({ messages: [] }), { maxRetries: 7 }, (model, options) => {
			expect(model).toBe(source);
			expect(options.maxRetries).toBe(7);
			return native;
		});
		expect(result).toBe(native);
		native.push({ type: "error", reason: "error", error: failure("429") });
		await result.result();
		expect(health.isAvailable(source.provider)).toBe(false);
		expect(terminal).not.toHaveBeenCalled();
	});

	it.each(["prompt", "schema"])("counts the system %s only on fallback selection", async (part) => {
		const { runtime, primary } = await providers();
		const remaining = vi.fn(() => ({ maxTotalTokens: 100 }));
		const route = routeRequests(
			new ModelRegistry(runtime),
			{ policy: approved, health: new ProviderHealthTracker(), remaining, notify: vi.fn() },
			{ blocked: () => false, charge: vi.fn(), terminal: vi.fn() },
		);
		const large = "x".repeat(800);
		const context = normalizeContext({
			messages: [],
			systemPrompt: part === "prompt" ? large : undefined,
			tools:
				part === "schema" ? [{ name: "lookup", description: "", parameters: { description: large } }] : undefined,
		});
		primary.setResponses([fauxAssistantMessage("ok")]);
		const source = primary.getModel();
		await route(source, context, { maxTokens: 10 }, (model, opts) =>
			runtime.streamSimple(model, context, opts),
		).result();
		expect(remaining).not.toHaveBeenCalled();
		// No billed usage: the prompt estimate alone must rule out a replacement.
		const stream = vi.fn(() => {
			const events = createAssistantMessageEventStream();
			events.push({ type: "error", reason: "error", error: failure("503") });
			return events;
		});
		await route(source, context, { maxTokens: 10 }, stream).result();
		expect(remaining).toHaveBeenCalledOnce();
		expect(stream).toHaveBeenCalledOnce();
	});

	it.each(["http://localhost:8000", "https://remote.invalid"])(
		"accepts only known free pricing under a USD cap: %s",
		async (baseUrl) => {
			const { runtime, primary, secondary, calls } = await providers();
			const registry = new ModelRegistry(runtime);
			const target = {
				...secondary.getModel(),
				baseUrl,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			};
			vi.spyOn(registry, "getAvailable").mockReturnValue([target]);
			const route = routeRequests(
				registry,
				{
					policy: approved,
					health: new ProviderHealthTracker(),
					remaining: () => ({ maxCostUsd: 0.01 }),
					notify: vi.fn(),
				},
				{ blocked: () => false, charge: vi.fn(), terminal: vi.fn() },
			);
			primary.setResponses([failure("503")]);
			secondary.setResponses([fauxAssistantMessage("ok")]);
			const context = normalizeContext({ messages: [] });
			await route(primary.getModel(), context, {}, (model, opts) =>
				runtime.streamSimple(model, context, opts),
			).result();
			expect(calls.map((c) => c.id)).toEqual(baseUrl.startsWith("http:") ? ["main", "backup"] : ["main"]);
		},
	);

	it("does not carry request-specific auth, payload or header overrides to another model", async () => {
		const { runtime, primary, secondary, calls } = await providers();
		primary.setResponses([failure("503")]);
		secondary.setResponses([fauxAssistantMessage("ok")]);
		const registry = new ModelRegistry(runtime);
		const ctx = normalizeContext({ messages: [] });
		const route = routeRequests(
			registry,
			{ policy: approved, health: new ProviderHealthTracker(), remaining: () => ({}), notify: vi.fn() },
			{ blocked: () => false, charge: vi.fn(), terminal: vi.fn() },
		);
		const response = await route(
			primary.getModel(),
			ctx,
			{
				apiKey: "request-only",
				env: { PRIVATE: "request-only" },
				headers: { "x-private": "request-only" },
				transformHeaders: () => ({ "x-secret": "request-only" }),
				sessionId: "source",
				metadata: { id: "private" },
				onPayload: vi.fn(),
				fetch: vi.fn(),
			},
			(model, opts) => runtime.streamSimple(model, ctx, opts),
		).result();
		expect(response.model).toBe("backup");
		expect(calls[0].options?.apiKey).toBe("request-only");
		expect(calls[1].options?.apiKey).toBe("fake-second");
		for (const key of ["env", "headers", "sessionId", "metadata", "onPayload", "fetch"] as const)
			expect(calls[1].options?.[key]).toBeUndefined();
	});

	it("honors the scoped catalog and Retry-After when only the response reports throttling", async () => {
		const { runtime, primary, calls } = await providers();
		const registry = new ModelRegistry(runtime);
		const health = new ProviderHealthTracker();
		const source = primary.getModel();
		const route = routeRequests(
			registry,
			{ policy: approved, health, remaining: () => ({}), notify: vi.fn(), scopedModels: [{ model: source }] },
			{ blocked: () => false, charge: vi.fn(), terminal: vi.fn() },
		);
		primary.setResponses([
			async (_, options, __, model) => {
				await options?.onResponse?.({ status: 429, headers: { "Retry-After": "5" } }, model);
				return failure("request failed");
			},
		]);
		const context = normalizeContext({ messages: [] });
		await route(source, context, {}, (model, opts) => runtime.streamSimple(model, context, opts)).result();
		expect(calls.map((c) => c.id)).toEqual(["main"]);
		const state = health.getState(source.provider);
		expect(state).toMatchObject({ kind: "cooldown", untilMs: state.updatedAt + 5000 });
	});

	it("denies ambiguous names, unknown remote cost, weaker capabilities and virtual targets", () => {
		const primary = fauxProvider({
			provider: "first",
			models: [
				{ id: "main", reasoning: true },
				{ id: "backup", reasoning: true },
			],
		}).getModel();
		const backup = { ...primary, id: "backup" };
		const options = {
			failedModel: primary,
			health: new ProviderHealthTracker(),
			enabled: true,
			configuredFallbacks: ["backup"],
		};
		for (const change of [
			{ api: "pi-virtual" },
			{ input: ["text"] as "text"[] },
			{ reasoning: false },
			{ maxTokens: 512 },
			{ contextWindow: 1000 },
			{ baseUrl: "https://example.invalid" },
			{ cost },
		]) {
			expect(resolveFailoverModel({ ...options, availableModels: [{ ...backup, ...change }] })).toBeUndefined();
		}
		expect(
			resolveFailoverModel({ ...options, availableModels: [backup, { ...backup, provider: "other" }] }),
		).toBeUndefined();
		expect(resolveFailoverModel({ ...options, availableModels: [backup] })).toBe(backup);
		vi.stubEnv("LYRA_DISABLE_FAST_FALLBACK", "1");
		expect(resolveFailoverModel({ ...options, availableModels: [backup] })).toBeUndefined();
	});

	it("filters bare file and environment IDs, treats only explicit true as consent and distinguishes quota from short windows", () => {
		writeFileSync(join(dir, "failover.json"), '{"models":["a","first/b"],"enabled":"true","allowPaid":1}');
		expect(loadFallbackPolicy(dir)).toEqual({
			models: ["first/b"],
			enabled: false,
			allowPaid: false,
			allowCrossProvider: false,
		});
		vi.stubEnv("LYRA_FALLBACK_MODELS", "second/c, a");
		expect(loadFallbackPolicy(dir).models).toEqual(["second/c"]);
		expect(classifyProviderError("429 insufficient_quota")).toMatchObject({ kind: "exhausted" });
		expect(classifyProviderError("429 quota exceeded per minute", 429, { "Retry-After": "2" })).toEqual({
			kind: "cooldown",
			reason: "rate limit",
			retryAfterMs: 2000,
		});
		expect(classifyProviderError("ECONNRESET")).toMatchObject({ kind: "cooldown", reason: "transient" });
		expect(classifyProviderError("You have hit your ChatGPT usage limit.", 429).kind).toBe("exhausted");
	});
});
