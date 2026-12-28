// Exercise /usage through the session's account overlay with temporary credentials and mocked HTTP only.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	ModelRegistry,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX, ProviderAccounts } from "../src/account-store.ts";
import { registerAccounts } from "../src/accounts.ts";
import { codexUsage } from "../src/codex-usage.ts";
import { registerSessionRouting } from "../src/session-routing.ts";

function token(id: string, expires = Date.now() + 3600000) {
	return {
		type: "oauth" as const,
		accountId: `secret-${id}`,
		access: `access-${id}`,
		refresh: `refresh-${id}`,
		expires,
	};
}

describe("/usage", () => {
	let root: string;
	let runtime: ModelRuntime | undefined;
	let pool: ProviderAccounts;
	const request = vi.fn<typeof fetch>();

	beforeEach(() => {
		vi.stubGlobal("fetch", request.mockReset());
		vi.stubEnv("OPENROUTER_API_KEY", undefined);
		vi.stubEnv("DEEPSEEK_API_KEY", undefined);
		vi.setSystemTime(new Date("2026-12-31T16:59:59Z"));
		root = mkdtempSync(join(tmpdir(), "lyra-usage-"));
		pool = new ProviderAccounts(root);
	});

	afterEach(async () => {
		await runtime?.dispose();
		runtime = undefined;
		rmSync(root, { recursive: true, force: true });
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	async function start(shared?: ReturnType<typeof token>) {
		const authPath = join(root, "auth.json");
		writeFileSync(authPath, JSON.stringify({ [CODEX]: shared }));
		runtime = await ModelRuntime.create({ authPath, modelsPath: null });
		const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
		const on = vi.fn();
		const pi = { registerCommand, on } as unknown as ExtensionAPI;
		registerAccounts(pi, root, vi.fn());
		registerSessionRouting(pi, root, vi.fn(), vi.fn());
		const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
		const ctx = {
			modelRegistry: new ModelRegistry(runtime),
			sessionManager: { getBranch: () => [] },
			ui: { notify },
		} as unknown as ExtensionCommandContext;
		for (const [event, handler] of on.mock.calls) if (event === "session_start") await handler({}, ctx);
		return async (name = "usage", args = "") => {
			notify.mockClear();
			const command = registerCommand.mock.calls.find(([id]) => id === name)![1];
			await command.handler(args, ctx);
			expect(notify).toHaveBeenCalledTimes(1);
			const message = notify.mock.calls[0][0];
			expect(message).not.toMatch(/secret|access-|refresh-/);
			return message;
		};
	}

	it("only probes on demand, including shared and paused aliases, without switching or writing", async () => {
		await pool.add(token("one"), "backup2");
		await pool.add(token("two"), "other");
		await pool.limited("secret-two", Date.now() + 60000);
		const run = await start(token("shared"));
		const file = join(root, "lyra-accounts", "codex.json");
		const before = readFileSync(file, "utf8");
		await run("health");
		await run("accounts", "list");
		await run("usage", "https://example.org");
		expect(request).not.toHaveBeenCalled();
		request.mockImplementation(async () =>
			Response.json({
				rate_limit: {
					primary_window: { used_percent: 22.5, reset_at: 1800000000 },
					secondary_window: { used_percent: 100, reset_at: 1800086400 },
				},
				email: "secret",
			}),
		);
		const message = await run();
		const quota = `  5h      ████████████████░░░░  77.5%  Jan 15, 3:00 PM
  Weekly  ░░░░░░░░░░░░░░░░░░░░   0%  Jan 16, 3:00 PM`;
		expect(message).toContain(`Codex Usage · Remaining · Resets in Phnom Penh (UTC+7)

default (/login)
${quota}

* backup2 (active)
${quota}

other
${quota}`);
		expect(request).toHaveBeenCalledTimes(3);
		for (const id of ["shared", "one", "two"])
			expect(request).toHaveBeenCalledWith("https://chatgpt.com/backend-api/wham/usage", {
				method: "GET",
				redirect: "error",
				signal: expect.any(AbortSignal),
				headers: { Authorization: `Bearer access-${id}`, "ChatGPT-Account-Id": `secret-${id}` },
			});
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("shows compact remaining bars and Phnom Penh reset dates across New Year", async () => {
		const run = await start(token("shared"));
		request.mockResolvedValueOnce(
			Response.json({
				rate_limit: {
					primary_window: { used_percent: 18, reset_at: Date.parse("2026-12-31T19:40:00Z") / 1000 },
					secondary_window: { used_percent: 34, reset_at: Date.parse("2027-01-04T01:11:00Z") / 1000 },
				},
			}),
		);
		expect(await run()).toContain(`  5h      ████████████████░░░░  82%  Tomorrow, 2:40 AM
  Weekly  █████████████░░░░░░░  66%  Jan 4, 8:11 AM`);
	});

	it("changes day at Phnom Penh midnight and distinguishes midnight from noon", async () => {
		request.mockImplementation(async () =>
			Response.json({
				rate_limit: {
					primary_window: { reset_after_seconds: 1 },
					secondary_window: { reset_at: Date.parse("2027-01-01T05:00:00Z") / 1000 },
				},
			}),
		);
		expect(await codexUsage("access-token", "secret-id")).toBe(`5h      unavailable  Tomorrow, 12:00 AM
  Weekly  unavailable  Tomorrow, 12:00 PM`);
		vi.setSystemTime(new Date("2026-12-31T17:00:00Z"));
		expect(await codexUsage("access-token", "secret-id")).toBe(`5h      unavailable  Today, 12:00 AM
  Weekly  unavailable  Today, 12:00 PM`);
	});

	it("isolates HTTP, network and JSON failures and preserves partial weekly data", async () => {
		for (const name of ["http", "network", "json", "week", "partial"]) await pool.add(token(name), name);
		const run = await start();
		request
			.mockResolvedValueOnce(new Response("secret", { status: 401, statusText: "secret" }))
			.mockRejectedValueOnce(new Error("secret"))
			.mockResolvedValueOnce(new Response("secret"))
			.mockResolvedValueOnce(
				Response.json({
					rate_limit: { primary_window: { limit_window_seconds: 604800, used_percent: 0, reset_at: 1e100 } },
				}),
			)
			.mockResolvedValueOnce(
				Response.json({
					rate_limit: { primary_window: { used_percent: "secret", reset_at: 1800000000 }, secondary_window: null },
				}),
			);
		const message = await run();
		expect(message).toContain(`Codex Usage · Remaining · Resets in Phnom Penh (UTC+7)

* http (active)
  unavailable (HTTP 401)

network
  unavailable

json
  unavailable

week
  5h      unavailable
  Weekly  ████████████████████  100%  unknown

partial
  5h      unavailable  Jan 15, 3:00 PM
  Weekly  unavailable`);
	});

	it("bounds a lookup and never echoes the abort reason", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort(new Error("secret")));
		request.mockImplementationOnce(async (_, options) => {
			options?.signal?.throwIfAborted();
			return Response.json({});
		});
		try {
			expect(await codexUsage("access-token", "secret-id")).toBe("unavailable (timed out)");
			expect(timeout).toHaveBeenCalledWith(10000);
		} finally {
			timeout.mockRestore();
		}
	});

	it("skips invalid and expired credentials", async () => {
		await pool.add(token("expired", 1), "old");
		const run = await start({ ...token("bad"), accountId: "" });
		const message = await run();
		expect(message).toContain("invalid OAuth login");
		expect(message).toContain("* old (active)\n  expired login");
		expect(request).not.toHaveBeenCalled();
	});

	it("shows an empty state without requesting usage", async () => {
		const run = await start();
		expect(await run("usage", "codex")).toContain("No Codex accounts");
		expect(request).not.toHaveBeenCalled();
	});
});
