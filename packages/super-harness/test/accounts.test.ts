// Account selection and token rotation across isolated sessions, without a live login.
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, type OAuthAuth, type OAuthCredential } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	ModelRegistry,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX, ProviderAccounts as CodexAccounts } from "../src/account-store.ts";
import { registerAccounts } from "../src/accounts.ts";

function token(accountId: string, expires = Date.now() + 3600000): OAuthCredential {
	return { type: "oauth", accountId, access: `access-${accountId}`, refresh: `refresh-${accountId}`, expires };
}

async function runList(root: string, args: string, auth: "none" | "oauth" | "api_key" | "pool") {
	const authPath = join(root, "auth.json");
	const stored =
		auth === "oauth"
			? token("secret-default")
			: auth === "api_key"
				? { type: "api_key", key: "secret-label" }
				: undefined;
	writeFileSync(authPath, JSON.stringify({ "openai-codex": stored }));
	const runtime = await ModelRuntime.create({ authPath, modelsPath: null });
	const { command, ctx, onChange, notify } = await startSession(root, runtime);
	await command.handler(args, { ...ctx, hasUI: false });
	await runtime.dispose();
	expect(onChange).not.toHaveBeenCalled();
	expect(notify).toHaveBeenCalledExactlyOnceWith(expect.any(String), "info");
	const [message] = notify.mock.calls[0];
	expect(message).not.toMatch(/secret|access-|refresh-/);
	return message;
}

async function startSession(root: string, runtime: ModelRuntime) {
	const modelRegistry = new ModelRegistry(runtime);
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const on = vi.fn();
	const onChange = vi.fn();
	registerAccounts({ registerCommand, on } as unknown as ExtensionAPI, root, onChange);
	const [name, command] = registerCommand.mock.calls[0];
	expect(name).toBe("accounts");
	const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
	const select = vi.fn<ExtensionCommandContext["ui"]["select"]>();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>();
	const input = vi.fn<ExtensionCommandContext["ui"]["input"]>();
	const ctx = {
		hasUI: true,
		ui: { notify, select, confirm, input },
		modelRegistry,
	} as unknown as ExtensionCommandContext;
	await on.mock.calls[0][1]({}, ctx);
	return { command, ctx, onChange, notify, select, confirm, input, modelRegistry };
}

describe("CodexAccounts", () => {
	let root: string;
	let dir: string;
	let file: string;
	let oauth: OAuthAuth;
	let pool: CodexAccounts;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "lyra-accounts-"));
		dir = join(root, "lyra-accounts");
		file = join(dir, "codex.json");
		oauth = { name: "test", login: vi.fn(), refresh: vi.fn(), toAuth: vi.fn() };
		pool = new CodexAccounts(root, oauth);
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	describe.each(["", "list"])("/accounts %s", (args) => {
		it("shows the normal Codex OAuth login without a managed account", async () => {
			const message = await runList(root, args, "oauth");
			expect(message).toContain("Codex OAuth (/login): signed in");
			expect(message).toContain("* default rank 1 (/login)");
		});

		it.each(["none", "api_key"] as const)("shows an explicit empty state for %s", async (auth) => {
			const message = await runList(root, args, auth);
			expect(message).not.toContain("signed in");
			expect(message).toContain("Codex OAuth (/login): not configured");
			expect(message).toContain("No accounts");
			expect(message).toContain("/accounts add");
		});

		it("does not count the pool's own auth as a normal login", async () => {
			await pool.add(token("secret-one"), "work");
			const message = await runList(root, args, "pool");
			expect(message).toContain("Codex OAuth (/login): not configured");
			expect(message).toContain("auto off");
			expect(message).toContain("* work rank 1");
			expect(message).not.toContain("No accounts");
		});

		it("lists existing aliases and the normal login together without changing either", async () => {
			await pool.add(token("secret-one"), "work");
			await pool.add(token("secret-two"), "personal");
			await pool.configure("priority", "personal", "0");
			await pool.configure("auto", "on");
			const reset = Date.now() + 60000;
			await pool.limited("secret-one", reset);
			const original = readFileSync(file, "utf8");
			const message = await runList(root, args, "oauth");
			expect(message).toContain("Codex OAuth (/login): signed in");
			expect(message).toContain("auto on");
			expect(message).toContain(
				`- personal rank 0\n- default rank 1 (/login)\n* work rank 1 until ${new Date(reset).toISOString()}`,
			);
			expect(message).not.toMatch(/pool|managed/i);
			expect(readFileSync(file, "utf8")).toBe(original);
		});
	});

	it("adds a second account through the login menu and switches without overwriting the original", async () => {
		const credentials = new InMemoryCredentialStore();
		const original = token("first");
		await credentials.modify(CODEX, async () => original);
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		try {
			const { modelRegistry, input, select } = await startSession(root, runtime);
			const saved = vi.fn();
			modelRegistry.loginOAuthAccount = async (id, save) => {
				saved(id, await save(token("second")));
			};
			select
				.mockResolvedValueOnce("Add another account")
				.mockImplementationOnce(async (_, choices) => choices.find((choice) => choice.endsWith(`(${CODEX})`)));
			input.mockResolvedValueOnce("backup");
			await modelRegistry.accountMenu?.();
			expect(saved).toHaveBeenCalledExactlyOnceWith(CODEX, "additional");
			expect(pool.enabled()).toBe(true);
			select
				.mockImplementationOnce(async (_, choices) => choices.find((choice) => choice.includes("backup")))
				.mockResolvedValueOnce("Switch");
			await modelRegistry.accountMenu?.();
			expect(pool.selected()?.accountId).toBe("second");
			expect(await credentials.read(CODEX)).toEqual(original);
		} finally {
			await runtime.dispose();
		}
	});

	it("rejects a pending logout if another session switched accounts", async () => {
		await pool.add(token("first"), "personal");
		await pool.add(token("second"), "backup");
		const [target] = (await pool.summary()).accounts;
		await pool.configure("switch", "backup");
		await expect(pool.configure("logout", target.name, undefined, target.revision)).rejects.toThrow(
			"Account changed",
		);
		expect((await pool.summary()).accounts).toHaveLength(2);
	});

	it("refuses native logout when an external replacement would target an unrelated alias", async () => {
		const credentials = new InMemoryCredentialStore();
		const accounts = new CodexAccounts(root, oauth, CODEX, credentials);
		await accounts.add(token("first"), "personal");
		await accounts.add(token("second"), "backup");
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		try {
			await startSession(root, runtime);
			const replacement = token("replacement");
			await credentials.modify(CODEX, async () => replacement);
			await expect(runtime.logout(CODEX)).rejects.toThrow("Credential store delete failed");
			expect(await credentials.read(CODEX)).toEqual(replacement);
			expect((await accounts.summary()).accounts.map((a) => a.name)).toContain("backup");
		} finally {
			await runtime.dispose();
		}
	});

	it("restores native Codex auth and invalidates sessions on logout of the last alias", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify(CODEX, async () => token("primary"));
		await pool.add(token("alias"), "work");
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		try {
			const { modelRegistry, onChange } = await startSession(root, runtime);
			expect(modelRegistry.getRegisteredNativeProvider(CODEX)).toBeDefined();
			await runtime.logout(CODEX);
			expect(onChange).toHaveBeenCalledOnce();
			expect(pool.enabled()).toBe(false);
			expect(modelRegistry.getRegisteredNativeProvider(CODEX)).toBeUndefined();
			expect(await modelRegistry.getApiKeyForProvider(CODEX)).toBe("access-primary");
		} finally {
			await runtime.dispose();
		}
	});

	it("keeps default metadata and failover consent across token rotation but not identity replacement", async () => {
		const defaults = new InMemoryCredentialStore();
		const accounts = new CodexAccounts(root, oauth, CODEX, defaults);
		await accounts.add(token("primary"), "personal");
		await accounts.add(token("alias"), "work");
		await accounts.configure("priority", "personal", "9");
		await accounts.configure("switch", "work");
		await accounts.configure("auto", "on");
		const rotated = { ...token("primary"), access: "rotated-access", refresh: "rotated-refresh" };
		await defaults.modify(CODEX, async () => rotated);
		expect(await accounts.choose(new Set(["alias"]))).toEqual(rotated);
		const until = Date.now() + 60000;
		await accounts.limited("primary", until);
		expect((await accounts.summary()).accounts).toContainEqual(
			expect.objectContaining({ name: "personal", priority: 9, until, active: true }),
		);
		expect(readFileSync(file, "utf8")).not.toMatch(/rotated-|access-primary|refresh-primary/);
		await defaults.modify(CODEX, async () => token("replacement"));
		expect((await accounts.summary()).accounts).toContainEqual(
			expect.objectContaining({ name: "default", priority: 1, until: 0, primary: true, active: false }),
		);
		await expect(accounts.choose(new Set(["alias"]))).rejects.toThrow("account paused");
		await accounts.configure("auto", "on");
		expect((await accounts.choose(new Set(["alias"]))).accountId).toBe("replacement");
	});

	it("rejects stale default actions and failover approval even if the name and access token are reused", async () => {
		const credentials = new InMemoryCredentialStore();
		const accounts = new CodexAccounts(root, oauth, CODEX, credentials);
		await accounts.add(token("first"), "default");
		const [target] = (await accounts.summary()).accounts;
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		try {
			const { modelRegistry, select, confirm, onChange, notify } = await startSession(root, runtime);
			select
				.mockImplementationOnce(async (_, choices) => choices[1])
				.mockResolvedValueOnce("Enable automatic failover");
			const replacement = { ...token("second"), access: "access-first" };
			confirm.mockImplementationOnce(async () => {
				await credentials.modify(CODEX, async () => replacement);
				return true;
			});
			await modelRegistry.accountMenu?.();
			expect(confirm).toHaveBeenCalledOnce();
			expect(notify).toHaveBeenCalledWith(expect.any(String), "warning");
			expect(onChange).not.toHaveBeenCalled();
			expect((await accounts.summary()).auto).toBe(false);
			await expect(accounts.configure("remove", target.name, undefined, target.revision)).rejects.toThrow(
				"Account changed",
			);
			await expect(accounts.add(token("first"), target.name, target)).rejects.toThrow("Account changed");
			expect(await credentials.read(CODEX)).toEqual(replacement);
		} finally {
			await runtime.dispose();
		}
	});

	it("isolates unreadable Codex aliases in lists and menus without falling back to its Pi login", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify(CODEX, async () => token("primary"));
		await pool.add(token("alias"));
		writeFileSync(file, "secret-fragment");
		const other = new CodexAccounts(root, oauth, "github-copilot");
		await other.add(token("other"), "healthy");
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		try {
			const { command, ctx, select, notify, modelRegistry, onChange } = await startSession(root, runtime);
			expect(await runtime.listCredentials()).toEqual([{ providerId: other.id, type: "oauth" }]);
			await command.handler("list", ctx);
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("OpenAI Codex"), "warning");
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("* healthy rank 1"), "info");
			await modelRegistry.accountMenu?.();
			expect(select.mock.calls[0][1]).toContainEqual(expect.stringContaining("healthy"));
			for (const [message] of notify.mock.calls) expect(message).not.toMatch(/secret|access-|refresh-/);
			await expect(modelRegistry.getProviderAuth(CODEX)).rejects.toThrow("Credential store read failed");
			await expect(runtime.logout(CODEX)).rejects.toThrow("Credential store delete failed");
			expect(onChange).not.toHaveBeenCalled();
			expect(readFileSync(file, "utf8")).toBe("secret-fragment");
		} finally {
			await runtime.dispose();
		}
	});

	it("keeps aliases stable on re-login and lists no credentials", async () => {
		expect(pool.enabled()).toBe(false);
		await expect(pool.add({ ...token("secret"), accountId: undefined })).rejects.toThrow("Invalid Codex login");
		await pool.add(token("secret"), "work");
		const replacement = { ...token("secret"), access: "replacement" };
		await expect(pool.add(replacement, "other")).rejects.toThrow("existing alias");
		await pool.add(replacement);
		expect((await pool.summary()).accounts).toMatchObject([{ name: "work", priority: 1, active: true }]);
		expect(await pool.choose(new Set())).toEqual(replacement);
		await expect(pool.add(token("other"), "work")).rejects.toThrow("duplicate");
		await pool.configure("remove", "work");
		expect(pool.enabled()).toBe(false);
	});

	it("recovers a stale lock after a crashed writer", async () => {
		await pool.add(token("a"));
		mkdirSync(`${file}.lock`);
		utimesSync(`${file}.lock`, 1, 1);
		await pool.configure("auto", "on");
		expect((await pool.summary()).auto).toBe(true);
	});

	it("respects manual selection, cooldowns, priority and tried identities", async () => {
		for (const name of ["a", "b", "c"]) await pool.add(token(name), name);
		await pool.configure("priority", "c", "0");
		await pool.limited("a", Date.now() + 60000);
		await pool.limited("a", 0);
		const tried = new Set<string>();
		await expect(pool.choose(tried)).rejects.toThrow("account paused");
		await pool.configure("auto", "on");
		expect((await pool.choose(tried)).accountId).toBe("c");
		expect((await pool.choose(tried)).accountId).toBe("b");
		await expect(pool.choose(tried)).rejects.toThrow("account paused");
		await pool.configure("auto", "off");
		await pool.configure("switch", "c");
		expect((await pool.choose(new Set())).accountId).toBe("c");
	});

	it("refreshes once under contention and persists the rotated canonical credential", async () => {
		const old = token("a", Date.now() + 1000);
		const next = { ...token("a"), refresh: "rotated" };
		await pool.add(old);
		vi.mocked(oauth.refresh).mockResolvedValue(next);
		const other = new CodexAccounts(root, oauth);
		expect(await Promise.all([pool.choose(new Set()), other.choose(new Set())])).toEqual([next, next]);
		expect(oauth.refresh).toHaveBeenCalledExactlyOnceWith(old, expect.any(AbortSignal));
		expect(await other.choose(new Set())).toEqual(next);
	});

	it("rejects failed, expired or cross-account refresh without leaking or replacing tokens", async () => {
		await pool.add(token("a", 0));
		const original = readFileSync(file, "utf8");
		vi.mocked(oauth.refresh)
			.mockRejectedValueOnce(new Error("refresh-secret"))
			.mockResolvedValueOnce(token("a", 0))
			.mockResolvedValueOnce(token("b"));
		const tried = new Set<string>();
		for (let i = 0; i < 3; i++)
			await expect(pool.choose(tried)).rejects.toThrow(
				/^Codex account unavailable\. Check \/accounts or sign in again with \/accounts add\.$/,
			);
		expect(tried.size).toBe(0);
		expect(readFileSync(file, "utf8")).toBe(original);
	});

	it("persists a rotated token but does not hand it out after cancellation", async () => {
		const controller = new AbortController();
		const next = token("a");
		await pool.add(token("a", 0));
		vi.mocked(oauth.refresh).mockImplementationOnce(async () => {
			controller.abort();
			return next;
		});
		const tried = new Set<string>();
		await expect(pool.choose(tried, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
		expect(tried.size).toBe(0);
		expect(await pool.choose(tried)).toEqual(next);
	});

	it("redacts malformed JSON and refuses to overwrite it", async () => {
		await pool.add(token("a"));
		writeFileSync(file, "secret-fragment");
		await expect(pool.choose(new Set())).rejects.toThrow(/^Unreadable account storage$/);
		await expect(pool.add(token("b"))).rejects.toThrow("Unreadable");
		expect(readFileSync(file, "utf8")).toBe("secret-fragment");
	});

	it.skipIf(process.platform === "win32")("requires private permissions and refuses symlinks", async () => {
		await pool.add(token("a"));
		expect(lstatSync(dir).mode & 0o777).toBe(0o700);
		expect(lstatSync(file).mode & 0o777).toBe(0o600);
		chmodSync(dir, 0o755);
		await expect(pool.choose(new Set())).rejects.toThrow("Unsafe");
		chmodSync(dir, 0o700);
		chmodSync(file, 0o644);
		await expect(pool.add(token("b"))).rejects.toThrow("Unsafe");
		chmodSync(file, 0o600);
		renameSync(file, `${file}.real`);
		symlinkSync(`${file}.real`, file);
		expect(() => pool.enabled()).toThrow("Unsafe");
	});
});
