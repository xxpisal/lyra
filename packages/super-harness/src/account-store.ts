// Private per-provider aliases. Pi owns the default credential; only its display metadata belongs here.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Credential, CredentialInfo, CredentialStore, OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { lock } from "proper-lockfile";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { codexUsage } from "./codex-usage.ts";

export const CODEX = "openai-codex";
export const label = Type.String({ pattern: "^[a-zA-Z0-9_-]{1,32}$" });
const timestamp = Type.Number({ minimum: 0, maximum: 8.64e15 });
const credentialSchema = Type.Object({
	type: Type.Literal("oauth"),
	access: Type.String({ minLength: 1 }),
	refresh: Type.String(),
	accountId: Type.Optional(Type.Unknown()),
	// OpenRouter issues permanent keys. Cooldowns still have to be renderable as dates.
	expires: Type.Union([timestamp, Type.Literal(Number.MAX_SAFE_INTEGER)]),
});
const metadata = { name: label, until: timestamp, priority: Type.Integer({ minimum: 0 }) };
const stateSchema = Type.Object({
	primary: Type.Optional(
		Type.Object({ ...metadata, identity: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })) }),
	),
	includeDefault: Type.Optional(Type.Boolean()),
	active: Type.String(),
	auto: Type.Boolean(),
	accounts: Type.Array(
		Type.Object({
			...metadata,
			// Only a recognizable OAuth record can be offered for individual repair.
			credential: Type.Object({ type: Type.Literal("oauth"), accountId: Type.Optional(Type.Unknown()) }),
		}),
	),
});
type State = Static<typeof stateSchema>;
type Entry = State["accounts"][number];
type Login = Entry["credential"];
type ValidEntry = Entry & { credential: OAuthCredential };

/** Only these locally authored errors may be shown in the account dialog. */
export class AccountError extends Error {}

const keyConflict =
	"Pi already stores an API key. Keep it, or explicitly remove that key with /logout before using /login for OAuth.";
const invalidLogin = "Review invalid OAuth logins in /accounts before signing in.";
const stale = "Account changed. Reopen /accounts.";

function sameLogin(a: OAuthCredential, b: OAuthCredential): boolean {
	return (
		a.access === b.access ||
		Boolean(a.refresh && a.refresh === b.refresh) ||
		Boolean(a.accountId && a.accountId === b.accountId)
	);
}

function nextName(state: State, prefix: string): string {
	let rank = 1;
	while (state.accounts.some((a) => a.name === `${prefix}-${rank}`) || state.primary?.name === `${prefix}-${rank}`)
		rank++;
	return `${prefix}-${rank}`;
}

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

export class ProviderAccounts {
	private readonly path: string;
	private readonly dir: string;
	private readonly oauth: OAuthAuth;
	readonly id: string;
	private readonly defaults?: CredentialStore;
	constructor(
		agentDir = getAgentDir(),
		oauth = openaiCodexProvider().auth.oauth!,
		id = CODEX,
		defaults?: CredentialStore,
	) {
		this.id = id;
		this.defaults = defaults;
		this.dir = join(agentDir, "lyra-accounts");
		// Extension ids are not necessarily safe file names.
		const file = id === CODEX ? "codex" : createHash("sha256").update(id).digest("hex");
		this.path = join(this.dir, `${file}.json`);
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
			(state.active ? !names.has(state.active) && state.primary?.name !== state.active : names.size > 0) ||
			(state.primary && names.has(state.primary.name)) ||
			names.size !== state.accounts.length
		)
			throw new Error("Invalid account storage");
		if (this.id === CODEX) {
			const ids = state.accounts.map((a) => a.credential.accountId).filter((id) => typeof id === "string" && id);
			if (new Set(ids).size !== ids.length) throw new Error("Invalid account storage");
		}
		return state;
	}

	// Hold the lock through refresh and atomic replacement: a rotated refresh token cannot be reused.
	private async update<T>(
		change: (state: State, unchanged: () => void) => Promise<T> | T,
		signal?: AbortSignal,
	): Promise<T> {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		if (!privateEntry(this.dir, "directory")) throw new Error("Unsafe account directory");
		let compromised = false;
		let temp: string | undefined;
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
			let write = true;
			const result = await change(state, () => {
				write = false;
			});
			if (compromised) throw new Error("Lost account lock");
			if (write) {
				// The provider callback can yield while refreshing or checking the shared slot.
				if (!privateEntry(this.dir, "directory")) throw new Error("Unsafe account directory");
				privateEntry(this.path, "file");
				state.accounts.sort((a, b) => a.priority - b.priority);
				temp = join(this.dir, randomUUID());
				writeFileSync(temp, JSON.stringify(state), { flag: "wx", mode: 0o600, flush: true });
			}
			// A slow flush can prevent the lock heartbeat from running before a stale takeover.
			const current = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
			if (!current || current.ino !== owner.ino || current.birthtimeNs !== owner.birthtimeNs) {
				compromised = true;
				throw new Error("Lost account lock");
			}
			if (temp) renameSync(temp, this.path);
			return result;
		} finally {
			try {
				if (temp) rmSync(temp, { force: true });
			} finally {
				if (!compromised) await release();
			}
		}
	}

	valid(credential: Login): credential is OAuthCredential {
		return (
			Check(credentialSchema, credential) &&
			(credential.expires !== Number.MAX_SAFE_INTEGER || this.id === "openrouter") &&
			(this.id !== CODEX ||
				(typeof credential.accountId === "string" &&
					credential.accountId.length > 0 &&
					credential.refresh.length > 0))
		);
	}

	enabled(): boolean {
		return this.read().accounts.length > 0;
	}

	private revision(credential: OAuthCredential): string {
		// Codex refresh rotates both tokens. Only its validated account id identifies the login.
		const key = this.id === CODEX ? String(credential.accountId) : credential.access;
		return createHash("sha256").update(key).digest("hex");
	}

	private targetRevision(state: State, entry: ValidEntry): string {
		// A dialog for a local alias must never authorize deleting the shared Pi slot, even for the same login.
		const revision = this.revision(entry.credential);
		return entry.name === state.primary?.name ? revision : `alias:${revision}`;
	}

	// Resolve the primary by reference. Never put the combined array back into the state written to disk.
	private async entries(state: State, inventory?: readonly CredentialInfo[]) {
		const stored = inventory ?? (await this.defaults?.list({ signal: AbortSignal.timeout(15000) }));
		const type = stored?.find((e) => e.providerId === this.id)?.type;
		// Inventory can race a replacement with a command key. A no-op modify returns the raw slot, unlike read.
		const credential =
			type === "oauth"
				? await this.defaults?.modify(this.id, async () => undefined, { signal: AbortSignal.timeout(15000) })
				: undefined;
		if (type === "oauth" && credential?.type !== "oauth") throw new AccountError(stale);
		const identity =
			this.id === CODEX && credential?.type === "oauth" && this.valid(credential)
				? this.revision(credential)
				: undefined;
		// An external logout, replacement or unbound legacy record cannot confer failover consent.
		if ((!credential && state.primary) || (this.id === CODEX && identity && state.primary?.identity !== identity)) {
			if (state.active === state.primary?.name) state.active = state.accounts[0]?.name ?? "";
			delete state.primary;
			state.includeDefault = false;
		}
		if (credential?.type !== "oauth") return { entries: state.accounts, apiKey: type === "api_key" };
		state.primary ??= {
			identity,
			name: state.accounts.some((a) => a.name === "default") ? nextName(state, "default") : "default",
			priority: 1,
			until: 0,
		};
		if (this.id === CODEX && !identity) {
			delete state.primary.identity;
			state.includeDefault = false;
		}
		state.active ||= state.primary.name;
		const entries: Entry[] = [{ ...state.primary, credential }, ...state.accounts];
		return { entries: entries.sort((a, b) => a.priority - b.priority), apiKey: false };
	}

	private usable(entry: Entry): entry is ValidEntry {
		return this.valid(entry.credential);
	}

	// Unlike choose(), a quota snapshot includes paused and inactive logins and never changes routing.
	async usage(inventory: readonly CredentialInfo[]) {
		if (this.id !== CODEX) throw new Error("Codex accounts required");
		const state = this.read();
		const { entries } = await this.entries(state, inventory);
		return Promise.all(
			entries.map(async ({ name, credential }) => {
				const account = { name, active: name === state.active, primary: name === state.primary?.name };
				if (!this.valid(credential) || typeof credential.accountId !== "string")
					return { ...account, quota: "invalid OAuth login. Review /accounts." };
				if (credential.expires <= Date.now())
					return { ...account, quota: "expired login. Reauthenticate in /accounts." };
				return { ...account, quota: await codexUsage(credential.access, credential.accountId) };
			}),
		);
	}

	async summary(inventory?: readonly CredentialInfo[]) {
		const state = this.read();
		const { entries, apiKey } = await this.entries(state, inventory);
		const invalid = [];
		const valid = [];
		for (const entry of entries) {
			if (this.usable(entry)) valid.push(entry);
			else {
				const { name } = entry;
				const primary = name === state.primary?.name;
				// No token or raw parser error in the display model. Check the entire bad record again under lock.
				const snapshot = structuredClone(entry.credential);
				invalid.push({
					name,
					primary,
					active: name === state.active,
					remove: () => this.removeInvalid(name, primary, snapshot),
				});
			}
		}
		return {
			auto: state.auto,
			loginIssue: apiKey ? keyConflict : invalid.length ? invalidLogin : undefined,
			invalid,
			accounts: valid.map((entry) => {
				const { name, priority, until } = entry;
				const revision = this.targetRevision(state, entry);
				// Identity survives token rotation, but a deletion confirmation must not.
				const snapshot = structuredClone(entry.credential);
				return {
					name,
					priority,
					until,
					active: state.active === name,
					primary: state.primary?.name === name,
					revision,
					remove: (action: "remove" | "logout") => this.configure(action, name, undefined, revision, snapshot),
				};
			}),
		};
	}

	// Pi's normal refresh callback runs under the same lock as switch, removal and reauthentication.
	selected(): OAuthCredential | undefined {
		const state = this.read();
		const entry = state.accounts.find((a) => a.name === state.active);
		if (!entry) return;
		if (!this.usable(entry)) throw new AccountError("Invalid OAuth login. Review /accounts.");
		return entry.credential;
	}

	async modify(fn: Parameters<CredentialStore["modify"]>[1], signal?: AbortSignal): Promise<Credential | undefined> {
		return this.update(async (state, unchanged) => {
			const current = state.accounts.find((a) => a.name === state.active);
			if (!current || !this.usable(current)) throw new AccountError(stale);
			const next = await fn(current.credential);
			if (next) {
				if (
					next.type !== "oauth" ||
					!this.valid(next) ||
					next.expires <= Date.now() ||
					(current.credential.accountId && current.credential.accountId !== next.accountId)
				)
					throw new Error("Invalid account refresh");
				current.credential = next;
			} else unchanged();
			return current.credential;
		}, signal);
	}

	async add(credential: OAuthCredential, name?: string, target?: AccountTarget): Promise<"default" | "additional"> {
		if (!this.valid(credential))
			throw new AccountError(this.id === CODEX ? "Invalid Codex login" : "Invalid OAuth login. Sign in again.");
		return this.update(async (state) => {
			const { entries: all, apiKey } = await this.entries(state);
			if (apiKey) throw new AccountError(keyConflict);
			const entries = all.filter((entry) => this.usable(entry));
			if (entries.length !== all.length) throw new AccountError(invalidLogin);
			const existing = entries.find((a) =>
				this.id === CODEX ? a.credential.accountId === credential.accountId : sameLogin(a.credential, credential),
			);
			const replacing = target
				? entries.find((a) => a.name === target.name && this.targetRevision(state, a) === target.revision)
				: undefined;
			if (
				target &&
				(!replacing || (replacing.credential.accountId && replacing.credential.accountId !== credential.accountId))
			)
				throw new AccountError(stale);
			if (existing && (target ? existing !== replacing : name !== undefined && existing.name !== name))
				throw new AccountError("Use the existing alias to sign in again");
			const account = replacing ?? existing;
			const alias = account?.name ?? name ?? nextName(state, "account");
			if (!Check(label, alias) || (!account && entries.some((a) => a.name === alias)))
				throw new AccountError("Invalid or duplicate name");
			if (this.defaults && (!entries.length || (account && account.name === state.primary?.name))) {
				await this.defaults.modify(this.id, async (current) => {
					if (current?.type === "api_key") throw new AccountError(keyConflict);
					if (
						account
							? current?.type !== "oauth" ||
								!this.valid(current) ||
								this.revision(current) !== this.revision(account.credential)
							: current !== undefined
					)
						throw new AccountError("Login changed. Reopen /accounts.");
					return credential;
				});
				state.primary = {
					name: alias,
					priority: account?.priority ?? 1,
					until: 0,
					identity: this.id === CODEX ? this.revision(credential) : undefined,
				};
				if (!entries.length) state.active = alias;
				return "default" as const;
			}
			if (account) {
				account.credential = credential;
				account.until = 0;
			} else {
				if (alias === state.primary?.name) throw new Error("Reserved name");
				state.accounts.push({ name: alias, credential, until: 0, priority: entries.length + 1 });
				state.active ||= alias;
			}
			return "additional" as const;
		});
	}

	private async removeInvalid(name: string, primary: boolean, snapshot: Login) {
		await this.update(async (state) => {
			const { entries } = await this.entries(state);
			const entry = entries.find((a) => a.name === name);
			if (
				!entry ||
				(name === state.primary?.name) !== primary ||
				this.usable(entry) ||
				!isDeepStrictEqual(entry.credential, snapshot)
			)
				throw new AccountError(stale);
			await this.remove(state, entries, entry, snapshot);
		});
	}

	private async remove(state: State, entries: Entry[], entry: Entry, snapshot?: Login) {
		if (entry.name === state.primary?.name) {
			const expected = snapshot ?? structuredClone(entry.credential);
			const removed = await this.defaults?.deleteIf?.(
				this.id,
				(current) => current.type === "oauth" && isDeepStrictEqual(current, expected),
			);
			if (!removed) throw new AccountError(stale);
			delete state.primary;
			state.includeDefault = false;
		} else state.accounts = state.accounts.filter((a) => a !== entry);
		if (state.active === entry.name) {
			const remaining = entries.filter((a) => a !== entry);
			const usable = remaining.filter((a) => this.usable(a));
			const next = usable.find((a) => a.until <= Date.now()) ?? usable[0] ?? remaining[0];
			state.active = next?.name ?? "";
			if (!usable.length) state.auto = false;
		}
	}

	async configure(
		action: string,
		name: string,
		value?: string,
		expected?: string | null,
		snapshot?: OAuthCredential,
	): Promise<void> {
		await this.update(async (state) => {
			const previous = state.active;
			const { entries } = await this.entries(state);
			// Native logout must target the same active login before and after resolving external changes.
			if (action === "logout" && ((previous && previous !== name) || state.active !== name))
				throw new AccountError(stale);
			if (action === "auto" && this.id === CODEX && (name === "on" || name === "off") && !value) {
				if (expected !== undefined && expected !== (state.primary?.identity ?? null)) throw new AccountError(stale);
				state.auto = name === "on";
				state.includeDefault = state.auto && entries.some((a) => a.name === state.primary?.name && this.usable(a));
				return;
			}
			const entry = entries.find((a) => a.name === name);
			if (
				!entry ||
				!this.usable(entry) ||
				(snapshot && !isDeepStrictEqual(entry.credential, snapshot)) ||
				(expected !== undefined && expected !== this.targetRevision(state, entry))
			)
				throw new AccountError(stale);
			const account = name === state.primary?.name ? state.primary : entry;
			if (action === "priority" && value && /^\d{1,6}$/.test(value)) account.priority = Number(value);
			else if (action === "switch" && !value) state.active = name;
			else if (
				action === "rename" &&
				value &&
				Check(label, value) &&
				value !== state.primary?.name &&
				!entries.some((a) => a.name === value)
			) {
				account.name = value;
				if (state.active === name) state.active = value;
			} else if ((action === "remove" || action === "logout") && !value) {
				await this.remove(state, entries, entry, snapshot);
			} else throw new Error("Invalid account action");
		});
	}

	// Codex alone has a verified pre-stream limit response. Recheck eligibility inside the writer lock.
	async choose(tried: Set<string>, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const credential = await this.update(async (state, unchanged) => {
			const { active, primary, includeDefault } = state;
			const identity = primary?.identity;
			const { entries } = await this.entries(state);
			const usable = entries.filter((a) => this.usable(a));
			if (!usable.some((a) => a.name === state.active))
				throw new AccountError("Codex account unavailable. Review /accounts.");
			// Existing auto settings predate default-account participation. Do not expand that consent.
			const eligible = usable.filter(
				(a) => a.name === state.active || (state.auto && (state.includeDefault || a.name !== state.primary?.name)),
			);
			const ready = eligible.filter((a) => a.until <= Date.now() && !tried.has(String(a.credential.accountId)));
			const account = ready.find((a) => a.name === state.active) ?? ready[0];
			if (!account || (tried.size && !state.auto)) {
				const reset = Math.min(...eligible.filter((a) => a.until > Date.now()).map((a) => a.until));
				// The adapter forwards only text. Keep the prefix, optional ISO reset and suffix in sync with
				// classifyProviderError; the pooled 429 integration test in routing.test.ts checks this contract.
				const when = Number.isFinite(reset) ? ` Earliest reset: ${new Date(reset).toISOString()}.` : "";
				throw new Error(`Codex account paused.${when} Review prior tool effects before continuing.`);
			}
			let current = account.credential;
			const refresh = async (stored: Credential | undefined) => {
				signal?.throwIfAborted();
				if (stored?.type !== "oauth" || !this.valid(stored) || stored.accountId !== current.accountId)
					throw new AccountError(stale);
				if (stored.expires > Date.now() + 300000) return stored;
				const next = await this.oauth.refresh(stored, AbortSignal.timeout(15000));
				if (!this.valid(next) || next.accountId !== current.accountId || next.expires <= Date.now())
					throw new Error("Invalid Codex refresh");
				return next;
			};
			const needsRefresh = current.expires <= Date.now() + 300000;
			if (needsRefresh) {
				try {
					if (account.name === state.primary?.name) {
						const next = await this.defaults!.modify(this.id, refresh);
						if (next?.type !== "oauth") throw new AccountError(stale);
						current = next;
					} else current = account.credential = await refresh(current);
				} catch {
					signal?.throwIfAborted();
					throw new Error("Codex account unavailable. Check /accounts or sign in again with /accounts add.");
				}
			}
			// A normal request still holds and verifies the lock, but needs no fsync or atomic replacement.
			if (
				active === account.name &&
				primary === state.primary &&
				identity === state.primary?.identity &&
				includeDefault === state.includeDefault &&
				!needsRefresh
			)
				unchanged();
			state.active = account.name;
			return current;
		}, signal);
		signal?.throwIfAborted();
		if (typeof credential.accountId !== "string") throw new Error("Invalid Codex account");
		tried.add(credential.accountId);
		return { ...credential, accountId: credential.accountId };
	}

	async limited(id: string, until: number): Promise<void> {
		if (!Check(timestamp, until)) throw new Error("Invalid Codex reset time");
		await this.update(async (state) => {
			const { entries } = await this.entries(state);
			for (const entry of entries) {
				if (entry.credential.accountId !== id) continue;
				const account = entry.name === state.primary?.name ? state.primary : entry;
				account.until = Math.max(until, account.until);
			}
		});
	}
}

export interface AccountTarget {
	name: string;
	revision: string;
}
