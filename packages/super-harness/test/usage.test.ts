// Exercise the command against a real registry with in-memory credential slots and mocked HTTP.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	ModelRegistry,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAccounts } from "../src/accounts.ts";

const key = (key: string): Credential => ({ type: "api_key", key });
const oauth = (access: string): Credential => ({
	type: "oauth",
	access,
	refresh: "secret-refresh",
	expires: Date.now() + 3600000,
});
const assistant = (provider: string, totalTokens: number) => ({
	type: "message",
	message: { role: "assistant", provider, usage: { totalTokens, input: 4, output: 3, cacheRead: 2, cacheWrite: 1 } },
});

describe("multi-provider /usage", () => {
	let root: string;
	let runtime: ModelRuntime;
	const request = vi.fn<typeof fetch>();
	beforeEach(() => {
		vi.stubGlobal("fetch", request.mockReset());
		vi.stubEnv("OPENROUTER_API_KEY", undefined);
		vi.stubEnv("DEEPSEEK_API_KEY", undefined);
		root = mkdtempSync(join(tmpdir(), "lyra-providers-"));
	});
	afterEach(async () => {
		await runtime.dispose();
		rmSync(root, { recursive: true, force: true });
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	async function start(slots: Record<string, Credential>, branch: unknown[] = [], providers = {}) {
		const read = vi.fn(async (id: string) => slots[id]);
		const credentials: CredentialStore = {
			read,
			list: async () => Object.entries(slots).map(([providerId, c]) => ({ providerId, type: c.type })),
			modify: async (id, fn) => {
				expect(await fn(slots[id])).toBeUndefined();
				return slots[id];
			},
			delete: vi.fn(),
		};
		const modelsPath = join(root, "models.json");
		writeFileSync(modelsPath, JSON.stringify({ providers }));
		runtime = await ModelRuntime.create({ credentials, modelsPath });
		const registry = new ModelRegistry(runtime);
		const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
		const on = vi.fn();
		registerAccounts({ registerCommand, on } as unknown as ExtensionAPI, root, vi.fn());
		const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
		const ctx = {
			modelRegistry: registry,
			sessionManager: { getBranch: () => branch },
			ui: { notify },
		} as unknown as ExtensionCommandContext;
		await on.mock.calls.find(([event]) => event === "session_start")![1]({}, ctx);
		expect(request).not.toHaveBeenCalled();
		const command = registerCommand.mock.calls.find(([name]) => name === "usage")![1];
		const refresh = vi.spyOn(registry, "refresh");
		return async (args = "") => {
			read.mockClear();
			notify.mockClear();
			await command.handler(args, ctx);
			expect(read).not.toHaveBeenCalled();
			expect(refresh).not.toHaveBeenCalled();
			expect(notify).toHaveBeenCalledTimes(1);
			const message = notify.mock.calls[0][0];
			expect(message).not.toMatch(/secret|\x1b/);
			return message;
		};
	}

	it("sums only active-branch assistant usage, including custom and historical providers, and filters before lookup", async () => {
		const branch = [
			assistant("google", 21),
			assistant("google", 11),
			assistant("past", 9),
			assistant("local", 0),
			{ type: "message", message: { role: "user", provider: "google", usage: { totalTokens: 200 } } },
		];
		const run = await start(
			{ google: key("secret"), openai: oauth("secret"), anthropic: key("secret"), openrouter: key("sk-or-secret") },
			branch,
			{
				local: {
					baseUrl: "https://example.org",
					api: "openai-completions",
					apiKey: "secret",
					models: [{ id: "demo" }],
				},
				empty: {
					baseUrl: "https://example.org",
					api: "openai-completions",
					models: [{ id: "demo" }],
				},
			},
		);
		const google = await run("gemini");
		expect(google).toContain("Current session: 32 tokens");
		expect(google).toContain("Google AI Studio");
		expect(google).not.toContain("OpenRouter");
		expect(await run("unknown")).toContain("Unknown provider");
		expect(request).not.toHaveBeenCalled();
		branch.push(assistant("google", 1));
		request.mockResolvedValueOnce(
			Response.json({ data: { usage: 0.25, limit: 10, limit_remaining: 9.75, label: "secret" } }),
		);
		const message = await run();
		expect(message).toContain("Current session: 33 tokens");
		expect(message).toContain("local · Current session: 10 tokens");
		expect(message).toContain("empty · Current session: 0 tokens");
		expect(message).toContain("past · Current session: 9 tokens");
		expect(message).toContain("OpenAI dashboard");
		expect(message).toContain("subscription OAuth");
		expect(message).toContain("Key spend $0.25 · limit $10 · limit remaining $9.75");
		expect(request).toHaveBeenCalledTimes(1);
		expect(request).toHaveBeenCalledWith("https://openrouter.ai/api/v1/key", {
			method: "GET",
			redirect: "error",
			signal: expect.any(AbortSignal),
			headers: { Authorization: "Bearer sk-or-secret" },
		});
	});

	it("uses only matching standard env and OAuth slots, with separate balances and remaining windows", async () => {
		vi.stubEnv("DEEPSEEK_API_KEY", "sk-secret");
		const run = await start({
			anthropic: oauth("sk-ant-oat01-secret"),
			openrouter: { type: "oauth", access: "sk-or-secret", refresh: "", expires: Number.MAX_SAFE_INTEGER },
		});
		request.mockResolvedValueOnce(
			Response.json({
				balance_infos: [
					{ currency: "USD", total_balance: "1.20", granted_balance: "0.20", topped_up_balance: "1.00" },
					{ currency: "CNY", total_balance: "secret" },
					{ currency: "secret" },
				],
			}),
		);
		const deep = await run("deepseek");
		expect(deep).toContain("Balance USD 1.20 · granted 0.20 · topped up 1.00");
		expect(deep).toContain("Balance CNY unavailable");
		expect(request).toHaveBeenCalledWith("https://api.deepseek.com/user/balance", {
			method: "GET",
			redirect: "error",
			signal: expect.any(AbortSignal),
			headers: { Authorization: "Bearer sk-secret" },
		});
		request.mockResolvedValueOnce(
			Response.json({
				five_hour: { utilization: 25, resets_at: "2030-01-05T03:00:00Z" },
				seven_day: { utilization: 100, resets_at: null },
			}),
		);
		const claude = await run("anthropic");
		expect(claude).toContain("75%  Jan 5, 10:00 AM");
		expect(claude).toContain("0%  unknown");
		expect(request).toHaveBeenCalledWith("https://api.anthropic.com/api/oauth/usage", {
			method: "GET",
			redirect: "error",
			signal: expect.any(AbortSignal),
			headers: { Authorization: "Bearer sk-ant-oat01-secret", "anthropic-beta": "oauth-2025-04-20" },
		});
		request.mockResolvedValueOnce(Response.json({ data: { usage: 0, limit: null, limit_remaining: null } }));
		expect(await run("openrouter")).toContain("Key spend $0 · limit not set");
	});

	it("never resolves a command, template, expired token, changed slot type or runtime override", async () => {
		const slots = {
			openrouter: key("sk-or-secret"),
			deepseek: key("sk-secret"),
			anthropic: { ...oauth("sk-ant-oat01-secret"), expires: 1 },
		};
		const run = await start(slots);
		slots.deepseek = key("sk-or-secret");
		slots.openrouter = key("sk-ant-oat01-secret");
		await run();
		slots.openrouter = key("!secret");
		slots.deepseek = key("$SECRET");
		expect(await run()).toContain("No live quota");
		slots.deepseek = oauth("secret");
		slots.openrouter = key("sk-or-secret");
		await runtime.setRuntimeApiKey("openrouter", "secret");
		await run();
		expect(request).not.toHaveBeenCalled();
	});

	it("skips provider and header overrides even with stored keys and matching provider ids", async () => {
		const run = await start({ openrouter: key("sk-or-secret"), deepseek: key("sk-secret") }, [], {
			openrouter: { baseUrl: "https://example.org" },
			deepseek: { headers: { "X-Custom": "secret" } },
		});
		expect(runtime.getError()).toBeUndefined();
		expect(await run("deepseek")).toContain("No live quota");
		expect(await run("openrouter")).toContain("No live quota");
		expect(request).not.toHaveBeenCalled();
	});

	it("isolates failed requests and never displays response text or exceptions", async () => {
		const run = await start({ openrouter: key("sk-or-secret"), deepseek: key("sk-secret") }, [
			assistant("deepseek", 71),
		]);
		request.mockImplementation(async (url) =>
			String(url).includes("deepseek")
				? new Response("secret", { status: 403, statusText: "secret" })
				: Response.json({ data: { usage: 2, limit: "secret" } }),
		);
		const message = await run();
		expect(message).toContain("71 tokens\nunavailable (HTTP 403)");
		expect(message).toContain("Key spend $2 · limit unavailable");
		request.mockRejectedValueOnce(new Error("secret"));
		expect(await run("openrouter")).toContain("unavailable");
	});
});
