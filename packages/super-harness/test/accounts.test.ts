// Account selection and token rotation across isolated sessions, without a live login.
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CredentialStore,
	InMemoryCredentialStore,
	type OAuthAuth,
	type OAuthCredential,
} from "@earendil-works/pi-ai";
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

	it("saves permanent OpenRouter logins, switches and reauthenticates without copying Pi's default", async () => {
		const credentials = new InMemoryCredentialStore();
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		const permanent = (access: string): OAuthCredential => ({
			type: "oauth",
			access,
			refresh: "",
			expires: Number.MAX_SAFE_INTEGER,
		});
		try {
			const { modelRegistry, input, select, confirm, command, ctx, notify } = await startSession(root, runtime);
			const destinations: string[] = [];
			let login = permanent("secret-shared");
			modelRegistry.loginOAuthAccount = async (id, save) => {
				expect(id).toBe("openrouter");
				destinations.push(await save(login));
			};
			input.mockResolvedValueOnce("personal").mockResolvedValueOnce("work");
			await modelRegistry.accountMenu?.("openrouter");
			login = permanent("secret-second");
			await modelRegistry.accountMenu?.("openrouter");
			expect(await modelRegistry.getApiKeyForProvider("openrouter")).toBe("secret-shared");
			for (const action of ["Switch", "Reauthenticate"]) {
				select
					.mockImplementationOnce(async (_, choices) => choices.find((choice) => choice.includes("work rank")))
					.mockResolvedValueOnce(action);
				confirm.mockResolvedValue(true);
				await modelRegistry.accountMenu?.();
				expect(await modelRegistry.getApiKeyForProvider("openrouter")).toBe(login.access);
				login = permanent("secret-rotated");
			}
			expect(destinations).toEqual(["default", "additional", "additional"]);
			expect(await credentials.read("openrouter")).toEqual(permanent("secret-shared"));
			const aliasFile = join(dir, readdirSync(dir)[0]);
			expect(readFileSync(aliasFile, "utf8")).not.toMatch(/secret-shared|secret-second/);
			const inventory = vi.spyOn(credentials, "list");
			await command.handler("list", ctx);
			expect(inventory).toHaveBeenCalledOnce();
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("* work rank 2"), "info");
			for (const [message, level] of notify.mock.calls) {
				expect(message).not.toMatch(/secret/);
				expect(level).not.toBe("warning");
			}
			const accounts = new CodexAccounts(root, oauth, "openrouter", credentials);
			await expect(accounts.add(permanent("secret-shared"), "duplicate")).rejects.toThrow("existing alias");
			await expect(accounts.limited("id", Number.MAX_SAFE_INTEGER)).rejects.toThrow("reset time");
			await expect(accounts.add({ ...login, expires: Number.MAX_SAFE_INTEGER - 1 })).rejects.toThrow(
				"Invalid OAuth",
			);
			await expect(pool.add(token("bad", Number.MAX_SAFE_INTEGER))).rejects.toThrow("Invalid Codex");
			await runtime.logout("openrouter");
			expect(await modelRegistry.getApiKeyForProvider("openrouter")).toBe("secret-shared");
		} finally {
			await runtime.dispose();
		}
	});

	it.each(["before", "during"])(
		"protects a stored Meta API key appearing %s login with an actionable, redacted warning",
		async (when) => {
			const credentials = new InMemoryCredentialStore();
			const key = { type: "api_key" as const, key: "secret-fixture" };
			if (when === "before") await credentials.modify("meta", async () => key);
			const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
			try {
				const { modelRegistry, input, notify, onChange } = await startSession(root, runtime);
				const read = vi.spyOn(credentials, "read");
				input.mockResolvedValueOnce("home");
				modelRegistry.loginOAuthAccount = async (_, save) => {
					await credentials.modify("meta", async () => key);
					await save(token("secret-login"));
				};
				await modelRegistry.accountMenu?.("meta");
				expect(input).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
				expect(notify).toHaveBeenCalledExactlyOnceWith(
					expect.stringMatching(/Meta: .*API key.*\/logout.*\/login/),
					"warning",
				);
				expect(notify.mock.calls[0][0]).not.toContain("secret");
				expect(read).not.toHaveBeenCalled();
				expect(onChange).not.toHaveBeenCalled();
				expect(await credentials.read("meta")).toEqual(key);
				expect(lstatSync(dir, { throwIfNoEntry: false }) ? readdirSync(dir) : []).toEqual([]);
			} finally {
				await runtime.dispose();
			}
		},
	);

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

	it.each(["missing", "api_key"])("preserves OAuth arriving after the logout inventory: %s", async (initial) => {
		const credentials = new InMemoryCredentialStore();
		if (initial === "api_key") await credentials.modify("meta", async () => ({ type: "api_key", key: "!fixture" }));
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		try {
			await startSession(root, runtime);
			const replacement = token("replacement");
			const list = credentials.list.bind(credentials);
			vi.spyOn(credentials, "list").mockImplementationOnce(async (options) => {
				const inventory = await list(options);
				await credentials.modify("meta", async () => replacement);
				return inventory;
			});
			const remove = vi.spyOn(credentials, "delete");
			if (initial === "missing") await runtime.logout("meta");
			else await expect(runtime.logout("meta")).rejects.toThrow("Credential store delete failed");
			expect(remove).not.toHaveBeenCalled();
			expect(await credentials.read("meta")).toEqual(replacement);
		} finally {
			await runtime.dispose();
		}
	});

	it.each(["unchanged", "oauth", "api_key"])("checks the raw command key under the logout lock: %s", async (kind) => {
		const credentials = new InMemoryCredentialStore();
		const key = { type: "api_key" as const, key: "!fixture", env: { REGION: "first" } };
		const unrelated = token("other");
		await credentials.modify("meta", async () => key);
		await credentials.modify(CODEX, async () => unrelated);
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		try {
			await startSession(root, runtime);
			const read = vi.spyOn(credentials, "read");
			const remove = vi.spyOn(credentials, "delete");
			if (kind === "unchanged") {
				await runtime.logout("meta");
				expect(await credentials.list()).toEqual([{ providerId: CODEX, type: "oauth" }]);
			} else {
				const replacement = kind === "oauth" ? token("replacement") : { ...key, env: { REGION: "second" } };
				const deleteIf = credentials.deleteIf.bind(credentials);
				vi.spyOn(credentials, "deleteIf").mockImplementationOnce(async (id, matches, options) => {
					await credentials.modify(id, async () => replacement);
					return deleteIf(id, matches, options);
				});
				await expect(runtime.logout("meta")).rejects.toThrow("Credential store delete failed");
				expect(await credentials.modify("meta", async () => undefined)).toEqual(replacement);
			}
			expect(remove).not.toHaveBeenCalled();
			// A successful logout refreshes provider availability, but only after the key is gone.
			expect(read.mock.settledResults).not.toContainEqual({
				type: "fulfilled",
				value: expect.objectContaining({ type: "api_key" }),
			});
			expect(await credentials.read(CODEX)).toEqual(unrelated);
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

	it("does not apply confirmation for a removed alias to a new shared login with the same name and identity", async () => {
		const credentials = new InMemoryCredentialStore();
		const login = token("same");
		await pool.add(login, "default");
		const [alias] = (await pool.summary()).accounts;
		await pool.configure("remove", "default");
		await credentials.modify(CODEX, async () => login);
		const accounts = new CodexAccounts(root, oauth, CODEX, credentials);
		await expect(accounts.configure("remove", alias.name, undefined, alias.revision)).rejects.toThrow(
			"Account changed",
		);
		await expect(accounts.add(login, alias.name, alias)).rejects.toThrow("Account changed");
		expect(await credentials.read(CODEX)).toEqual(login);
	});

	it.each(["valid", "invalid"])("preserves a replacement racing %s shared OAuth removal", async (kind) => {
		const authPath = join(root, "auth.json");
		const original = token("primary");
		if (kind === "invalid") original.access = "";
		writeFileSync(authPath, JSON.stringify({ [CODEX]: original }));
		const runtime = await ModelRuntime.create({ authPath, modelsPath: null });
		try {
			let defaults!: CredentialStore;
			runtime.setAccountStore((base) => {
				defaults = base;
				return base;
			});
			const { modelRegistry, select, confirm, notify, onChange } = await startSession(root, runtime);
			const replacement =
				kind === "valid" ? { ...original, refresh: "rotated" } : { type: "api_key" as const, key: "fixture" };
			select.mockImplementationOnce(async (_, choices) => choices.find((choice) => choice.includes("default")));
			if (kind === "valid") select.mockResolvedValueOnce("Remove");
			confirm.mockImplementationOnce(async () => {
				// Another writer wins immediately after the raw recheck releases Pi's lock.
				const modify = defaults.modify.bind(defaults);
				vi.spyOn(defaults, "modify").mockImplementationOnce(async (id, fn, options) => {
					const checked = await modify(id, fn, options);
					await modify(id, async () => replacement);
					return checked;
				});
				return true;
			});
			const read = vi.spyOn(defaults, "read");
			await modelRegistry.accountMenu?.();
			expect(read).not.toHaveBeenCalled();
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("Account changed"), "warning");
			expect(onChange).not.toHaveBeenCalled();
			expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({ [CODEX]: replacement });
			expect(lstatSync(file, { throwIfNoEntry: false })).toBeUndefined();
		} finally {
			await runtime.dispose();
		}
	});

	it("requires fresh confirmation after a same-identity replacement", async () => {
		const defaults = new InMemoryCredentialStore();
		const accounts = new CodexAccounts(root, oauth, CODEX, defaults);
		const original = token("primary");
		await accounts.add(original, "home");
		const [target] = (await accounts.summary()).accounts;
		const replacement = { ...original, refresh: "rotated" };
		await defaults.modify(CODEX, async () => replacement);
		await expect(target.remove("remove")).rejects.toThrow("Account changed");
		expect(await defaults.read(CODEX)).toEqual(replacement);
		const [current] = (await accounts.summary()).accounts;
		await current.remove("logout");
		expect(await defaults.read(CODEX)).toBeUndefined();
	});

	it("does not fall back to unconditional removal without atomic store support", async () => {
		const storage = new InMemoryCredentialStore();
		const defaults: CredentialStore = {
			list: storage.list.bind(storage),
			read: storage.read.bind(storage),
			modify: storage.modify.bind(storage),
			delete: vi.fn(),
		};
		const accounts = new CodexAccounts(root, oauth, CODEX, defaults);
		await accounts.add(token("primary"), "home");
		const before = readFileSync(file, "utf8");
		await expect(accounts.configure("remove", "home")).rejects.toThrow("Account changed");
		await storage.modify(CODEX, async () => ({ ...token("primary"), access: "" }));
		const [invalid] = (await accounts.summary()).invalid;
		await expect(invalid.remove()).rejects.toThrow("Account changed");
		expect(defaults.delete).not.toHaveBeenCalled();
		expect(readFileSync(file, "utf8")).toBe(before);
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
			expect(notify.mock.calls.filter(([, level]) => level === "warning")).toHaveLength(1);
			for (const [message] of notify.mock.calls) expect(message).not.toMatch(/secret|access-|refresh-/);
			await expect(modelRegistry.getProviderAuth(CODEX)).rejects.toThrow("Credential store read failed");
			await expect(runtime.logout(CODEX)).rejects.toThrow("Credential store delete failed");
			expect(onChange).not.toHaveBeenCalled();
			expect(readFileSync(file, "utf8")).toBe("secret-fragment");
		} finally {
			await runtime.dispose();
		}
	});

	it("requires confirmation for a bad shared OAuth record and refuses a replacement, including an API key", async () => {
		const credentials = new InMemoryCredentialStore();
		const invalid = { ...token("secret-bad"), access: "" };
		await credentials.modify("meta", async () => invalid);
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		try {
			const { modelRegistry, select, confirm, notify, onChange } = await startSession(root, runtime);
			select.mockImplementation(async (_, choices) => choices.find((choice) => choice.includes("Remove invalid")));
			await expect(runtime.logout("meta")).rejects.toThrow("Credential store delete failed");
			confirm.mockResolvedValueOnce(false);
			await modelRegistry.accountMenu?.();
			expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Meta"), expect.stringContaining("shared"));
			expect(await credentials.read("meta")).toEqual(invalid);
			for (const replacement of [
				{ ...invalid, refresh: "secret-replaced" },
				token("secret-new"),
				{ type: "api_key" as const, key: "secret-key" },
			]) {
				confirm.mockImplementationOnce(async () => {
					await credentials.modify("meta", async () => replacement);
					return true;
				});
				await modelRegistry.accountMenu?.("meta");
				expect(await credentials.read("meta")).toEqual(replacement);
				await credentials.modify("meta", async () => invalid);
			}
			expect(onChange).not.toHaveBeenCalled();
			confirm.mockResolvedValueOnce(true);
			await modelRegistry.accountMenu?.("meta");
			expect(await credentials.read("meta")).toBeUndefined();
			expect(onChange).toHaveBeenCalledOnce();
			for (const [message] of notify.mock.calls) expect(message).not.toContain("secret");
		} finally {
			await runtime.dispose();
		}
	});

	it("quarantines a bad alias, keeps a healthy sibling usable, and removes only the confirmed record", async () => {
		const credentials = new InMemoryCredentialStore();
		const shared = token("secret-shared");
		await credentials.modify(CODEX, async () => shared);
		await pool.add(token("secret-broken"), "bad");
		await pool.add(token("secret-ok"), "healthy");
		const original = readFileSync(file, "utf8");
		writeFileSync(file, original.replace("access-secret-broken", ""));
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		try {
			const { modelRegistry, select, confirm, notify, command, ctx } = await startSession(root, runtime);
			await expect(modelRegistry.getProviderAuth(CODEX)).rejects.toThrow("Credential store read failed");
			await expect(runtime.logout(CODEX)).rejects.toThrow("Credential store delete failed");
			await command.handler("remove bad", ctx);
			expect((await pool.summary()).invalid).toHaveLength(1);
			await command.handler("switch healthy", ctx);
			expect((await pool.choose(new Set())).accountId).toBe("secret-ok");
			select.mockImplementation(async (_, choices) => choices.find((choice) => choice.includes("Remove invalid")));
			confirm.mockImplementationOnce(async () => {
				writeFileSync(file, readFileSync(file, "utf8").replace("refresh-secret-broken", "secret-changed"));
				return true;
			});
			await modelRegistry.accountMenu?.();
			expect(readFileSync(file, "utf8")).toContain("secret-changed");
			confirm.mockResolvedValueOnce(true);
			await modelRegistry.accountMenu?.();
			expect((await pool.summary()).invalid).toHaveLength(0);
			expect(pool.selected()?.accountId).toBe("secret-ok");
			expect(await credentials.read(CODEX)).toEqual(shared);
			expect(readFileSync(file, "utf8")).not.toMatch(/secret-shared|secret-changed/);
			for (const [message] of notify.mock.calls) expect(message).not.toContain("secret");
		} finally {
			await runtime.dispose();
		}
	});

	it.skipIf(process.platform === "win32")(
		"refuses repair if the private file becomes unsafe during confirmation",
		async () => {
			await pool.add(token("bad"));
			const invalid = readFileSync(file, "utf8").replace("access-bad", "");
			writeFileSync(file, invalid);
			const [target] = (await pool.summary()).invalid;
			chmodSync(file, 0o644);
			await expect(target.remove()).rejects.toThrow("Unsafe");
			chmodSync(file, 0o600);
			renameSync(file, `${file}.real`);
			symlinkSync(`${file}.real`, file);
			await expect(target.remove()).rejects.toThrow("Unsafe");
			expect(readFileSync(file, "utf8")).toBe(invalid);
		},
	);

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

	it("warns when manually switching to a paused account without clearing the cooldown", async () => {
		await pool.add(token("a"), "work");
		await pool.add(token("b"), "personal");
		const until = Date.now() + 60000;
		await pool.limited("b", until);
		const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
		try {
			const { modelRegistry, select, notify } = await startSession(root, runtime);
			select
				.mockImplementationOnce(async (_, choices) => choices.find((choice) => choice.includes("personal")))
				.mockResolvedValueOnce("Switch");
			await modelRegistry.accountMenu?.();
			expect(notify).toHaveBeenCalledWith(
				expect.stringContaining(`paused until ${new Date(until).toISOString()}`),
				"warning",
			);
			await expect(pool.choose(new Set())).rejects.toThrow("account paused");
		} finally {
			await runtime.dispose();
		}
	});

	it("keeps a fresh selection read-only and prefers an available account after removal", async () => {
		for (const name of ["active", "cooling", "ready"]) await pool.add(token(name), name);
		await pool.limited("cooling", Date.now() + 60000);
		const before = lstatSync(file, { bigint: true });
		expect((await pool.choose(new Set())).accountId).toBe("active");
		const after = lstatSync(file, { bigint: true });
		expect(after.ino).toBe(before.ino);
		expect(after.mtimeNs).toBe(before.mtimeNs);
		await pool.configure("remove", "active");
		expect(pool.selected()?.accountId).toBe("ready");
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
