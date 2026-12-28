// Lyra-only Codex credentials and account selection, shared across isolated sessions.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { lock } from "proper-lockfile";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { pooledCodexProvider } from "./codex-provider.ts";

const label = Type.String({ pattern: "^[a-zA-Z0-9_-]{1,32}$" });
const timestamp = Type.Number({ minimum: 0, maximum: 8.64e15 });
const credentialSchema = Type.Object({
	type: Type.Literal("oauth"),
	accountId: Type.String({ minLength: 1 }),
	access: Type.String({ minLength: 1 }),
	refresh: Type.String({ minLength: 1 }),
	expires: timestamp,
});
const stateSchema = Type.Object({
	active: Type.String(),
	auto: Type.Boolean(),
	accounts: Type.Array(
		Type.Object({
			name: label,
			credential: credentialSchema,
			until: timestamp,
			priority: Type.Integer({ minimum: 0 }),
		}),
	),
});
type State = Static<typeof stateSchema>;
const usage = "/accounts [list | add [name] | switch <name> | remove <name> | priority <name> <rank> | auto on|off]";

function privateEntry(path: string, kind: "directory" | "file"): boolean {
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (!entry) return false;
	if (
		(kind === "directory" ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1) ||
		(process.platform !== "win32" && ((entry.mode & 0o077) !== 0 || entry.uid !== process.geteuid?.()))
	)
		throw new Error("Unsafe account storage");
	return true;
}

export class CodexAccounts {
	private readonly path: string;
	private readonly dir: string;
	private readonly oauth: OAuthAuth;
	constructor(agentDir = getAgentDir(), oauth = openaiCodexProvider().auth.oauth!) {
		this.dir = join(agentDir, "lyra-accounts");
		this.path = join(this.dir, "codex.json");
		this.oauth = oauth;
	}

	private read(): State {
		if (!privateEntry(this.dir, "directory") || !privateEntry(this.path, "file"))
			return { active: "", auto: false, accounts: [] };
		let state: unknown;
		try {
			state = JSON.parse(readFileSync(this.path, "utf8"));
		} catch {
			// JSON parser diagnostics may include a fragment of a token.
			throw new Error("Unreadable account storage");
		}
		if (!Check(stateSchema, state)) throw new Error("Invalid account storage");
		const names = new Set(state.accounts.map((a) => a.name));
		if (
			(names.size ? !names.has(state.active) : state.active !== "") ||
			names.size !== state.accounts.length ||
			new Set(state.accounts.map((a) => a.credential.accountId)).size !== names.size
		)
			throw new Error("Invalid account storage");
		return state;
	}

	// Hold the lock through refresh and atomic replacement: a rotated refresh token cannot be reused.
	private async update(change: (state: State) => Promise<void> | void, signal?: AbortSignal): Promise<void> {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		if (!privateEntry(this.dir, "directory")) throw new Error("Unsafe account directory");
		let compromised = false;
		const temp = join(this.dir, randomUUID());
		const release = await lock(this.path, {
			realpath: false,
			stale: 30000,
			retries: { retries: 70, minTimeout: 50, maxTimeout: 500 },
			onCompromised: () => {
				compromised = true;
			},
		});
		try {
			const lockPath = `${this.path}.lock`;
			const owner = lstatSync(lockPath, { bigint: true });
			signal?.throwIfAborted();
			const state = this.read();
			await change(state);
			if (compromised) throw new Error("Lost account lock");
			state.accounts.sort((a, b) => a.priority - b.priority);
			writeFileSync(temp, JSON.stringify(state), { flag: "wx", mode: 0o600, flush: true });
			// A slow flush can prevent the lock heartbeat from running before a stale takeover.
			const current = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
			if (!current || current.ino !== owner.ino || current.birthtimeNs !== owner.birthtimeNs) {
				compromised = true;
				throw new Error("Lost account lock");
			}
			renameSync(temp, this.path);
		} finally {
			try {
				rmSync(temp, { force: true });
			} finally {
				if (!compromised) await release();
			}
		}
	}

	enabled(): boolean {
		return this.read().accounts.length > 0;
	}

	list(): string {
		const state = this.read();
		return [
			`Codex auto ${state.auto ? "on" : "off"} (lower rank first)`,
			...state.accounts.map(
				(a) =>
					`${a.name === state.active ? "*" : "-"} ${a.name} rank ${a.priority}${a.until > Date.now() ? ` until ${new Date(a.until).toISOString()}` : ""}`,
			),
			usage,
		].join("\n");
	}

	async add(credential: OAuthCredential, name?: string): Promise<void> {
		if (!Check(credentialSchema, credential)) throw new Error("Invalid Codex login");
		await this.update((state) => {
			const existing = state.accounts.find((a) => a.credential.accountId === credential.accountId);
			if (existing) {
				if (name !== undefined && name !== existing.name)
					throw new Error("Use the existing alias to sign in again");
				existing.credential = credential;
				return;
			}
			let rank = 1;
			while (state.accounts.some((a) => a.name === `account-${rank}`)) rank++;
			const alias = name ?? `account-${rank}`;
			if (!Check(label, alias) || state.accounts.some((a) => a.name === alias))
				throw new Error("Invalid or duplicate name");
			state.accounts.push({ name: alias, credential, until: 0, priority: state.accounts.length + 1 });
			state.active ||= alias;
		});
	}

	async configure(action: string, name: string, rank?: string): Promise<void> {
		await this.update((state) => {
			if (action === "auto" && (name === "on" || name === "off") && !rank) {
				state.auto = name === "on";
				return;
			}
			const account = state.accounts.find((a) => a.name === name);
			if (!account) throw new Error(usage);
			if (action === "priority" && rank && /^\d{1,6}$/.test(rank)) account.priority = Number(rank);
			else if (action === "switch" && !rank) state.active = name;
			else if (action === "remove" && !rank) {
				state.accounts.splice(state.accounts.indexOf(account), 1);
				if (state.active === name) state.active = state.accounts[0]?.name ?? "";
				if (!state.active) state.auto = false;
			} else throw new Error(usage);
		});
	}

	async choose(tried: Set<string>, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const state = this.read();
		const eligible = state.accounts.filter((a) => state.auto || a.name === state.active);
		const ready = eligible.filter((a) => a.until <= Date.now() && !tried.has(a.credential.accountId));
		const account = ready.find((a) => a.name === state.active) ?? ready[0];
		if (!account) {
			if (!eligible.length) throw new Error("No Codex accounts. Use /accounts add.");
			const reset = Math.min(...eligible.filter((a) => a.until > Date.now()).map((a) => a.until));
			if (!Number.isFinite(reset))
				throw new Error("No untried Codex accounts. Review prior tool effects before continuing.");
			throw new Error(
				`Codex ${state.auto ? "pool" : "account"} paused. Earliest reset: ${new Date(reset).toISOString()}. Review prior tool effects. Wait and ask to continue, or explicitly choose /model before continuing.`,
			);
		}
		let credential = account.credential;
		if (credential.expires <= Date.now() + 300000 || state.active !== account.name) {
			await this.update(async (latest) => {
				signal?.throwIfAborted();
				const current = latest.accounts.find((a) => a.credential.accountId === credential.accountId);
				if (
					!current ||
					current.until > Date.now() ||
					(latest.active !== state.active && latest.active !== current.name) ||
					(!latest.auto && latest.active !== current.name)
				)
					throw new Error("Account changed");
				if (current.credential.expires <= Date.now() + 300000) {
					const refreshed = await this.oauth.refresh(current.credential, AbortSignal.timeout(15000));
					if (
						!Check(credentialSchema, refreshed) ||
						refreshed.accountId !== credential.accountId ||
						refreshed.expires <= Date.now()
					)
						throw new Error("Invalid Codex refresh");
					current.credential = refreshed;
				}
				credential = current.credential;
				latest.active = current.name;
			}, signal).catch(() => {
				signal?.throwIfAborted();
				throw new Error("Codex account unavailable. Check /accounts or sign in again with /accounts add.");
			});
		}
		signal?.throwIfAborted();
		tried.add(credential.accountId);
		return credential;
	}

	async limited(id: string, until: number): Promise<void> {
		if (!Check(timestamp, until)) throw new Error("Invalid Codex reset time");
		await this.update((state) => {
			const account = state.accounts.find((a) => a.credential.accountId === id);
			if (account) account.until = Math.max(until, account.until);
		});
	}
}

async function login(ctx: ExtensionContext, oauth: OAuthAuth) {
	const signal = ctx.signal ?? AbortSignal.timeout(900000);
	return oauth.login({
		signal,
		notify(event) {
			if (event.type === "auth_url") ctx.ui.notify(`Open in a browser: ${event.url}`, "info");
			else if (event.type === "device_code")
				ctx.ui.notify(`Open ${event.verificationUri} and enter ${event.userCode}`, "info");
			else ctx.ui.notify(event.message, "info");
		},
		async prompt(prompt) {
			const options = { signal: prompt.signal ?? signal };
			if (prompt.type === "select") {
				const answer = await ctx.ui.select(
					prompt.message,
					prompt.options.map((o) => o.label),
					options,
				);
				const choice = prompt.options.find((o) => o.label === answer);
				if (choice) return choice.id;
			} else {
				const answer = await ctx.ui.input(prompt.message, prompt.placeholder, options);
				if (answer) return answer;
			}
			throw new Error("Login cancelled");
		},
	});
}

export function registerAccounts(pi: ExtensionAPI, agentDir: string | undefined, onChange: () => void) {
	const base = openaiCodexProvider();
	const pool = new CodexAccounts(agentDir, base.auth.oauth);
	// Do not silently fall back to another identity when an existing store cannot be read.
	let enabled = true;
	try {
		enabled = pool.enabled();
	} catch {
		// The pooled provider will surface the storage error on selection.
	}
	let provider = enabled ? pooledCodexProvider(pool, base) : undefined;
	if (provider) pi.registerProvider(provider);
	pi.registerCommand("accounts", {
		description: usage,
		async handler(args, ctx) {
			const [action, name, rank, extra] = args.trim().split(/\s+/);
			try {
				if (action === "add" && !rank && ctx.hasUI && (!name || Check(label, name))) {
					await pool.add(await login(ctx, base.auth.oauth!), name);
				} else if (!action || action === "list") {
					ctx.ui.notify(pool.list(), "info");
					return;
				} else if (name && !extra) await pool.configure(action, name, rank);
				else throw new Error(usage);
				if (pool.enabled() !== Boolean(provider)) {
					if (provider) {
						pi.unregisterProvider(base.id);
						provider = undefined;
					} else {
						provider = pooledCodexProvider(pool, base);
						pi.registerProvider(provider);
					}
					onChange();
					await ctx.modelRegistry.refresh({ allowNetwork: false });
				}
				ctx.ui.notify(pool.list(), "info");
			} catch {
				ctx.ui.notify(
					`Account change failed or cancelled. Check login, unique names and private storage. ${usage}`,
					"warning",
				);
			}
		},
	});
	return () => provider;
}
