// Private per-provider aliases. Pi owns the default credential; only its display metadata belongs here.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Credential, CredentialStore, OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { lock } from "proper-lockfile";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

export const CODEX = "openai-codex";
export const label = Type.String({ pattern: "^[a-zA-Z0-9_-]{1,32}$" });
const timestamp = Type.Number({ minimum: 0, maximum: 8.64e15 });
const credentialSchema = Type.Object({
	type: Type.Literal("oauth"),
	access: Type.String({ minLength: 1 }),
	refresh: Type.String(),
	accountId: Type.Optional(Type.Unknown()),
	expires: timestamp,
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
			credential: credentialSchema,
		}),
	),
});
type Entry = Static<typeof stateSchema>["accounts"][number] & { credential: OAuthCredential };
type State = Omit<Static<typeof stateSchema>, "accounts"> & { accounts: Entry[] };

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
			state.accounts.some((a) => !this.valid(a.credential)) ||
			names.size !== state.accounts.length ||
			(this.id === CODEX && new Set(state.accounts.map((a) => a.credential.accountId)).size !== names.size)
		)
			throw new Error("Invalid account storage");
		return state;
	}

	// Hold the lock through refresh and atomic replacement: a rotated refresh token cannot be reused.
	private async update<T>(change: (state: State) => Promise<T> | T, signal?: AbortSignal): Promise<T> {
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
			const result = await change(state);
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
			return result;
		} finally {
			try {
				rmSync(temp, { force: true });
			} finally {
				if (!compromised) await release();
			}
		}
	}

	private valid(credential: OAuthCredential): boolean {
		return (
			Check(credentialSchema, credential) &&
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

	private async defaultLogin(): Promise<OAuthCredential | undefined> {
		if (!this.defaults) return;
		const options = { signal: AbortSignal.timeout(15000) };
		const stored = await this.defaults.list(options);
		if (!stored.some((e) => e.providerId === this.id && e.type === "oauth")) return;
		const credential = await this.defaults.read(this.id, options);
		if (credential?.type !== "oauth" || !this.valid(credential)) throw new Error("Invalid stored login");
		return credential;
	}

	// Resolve the primary by reference. Never put the combined array back into the state written to disk.
	private async entries(state: State): Promise<Entry[]> {
		const credential = await this.defaultLogin();
		const identity = this.id === CODEX && credential ? this.revision(credential) : undefined;
		// An external logout, replacement or unbound legacy record cannot confer failover consent.
		if (this.id === CODEX && (!identity || state.primary?.identity !== identity)) {
			if (state.active === state.primary?.name) state.active = state.accounts[0]?.name ?? "";
			delete state.primary;
			state.includeDefault = false;
		}
		if (!credential) return state.accounts;
		state.primary ??= {
			identity,
			name: state.accounts.some((a) => a.name === "default") ? nextName(state, "default") : "default",
			priority: 1,
			until: 0,
		};
		state.active ||= state.primary.name;
		return [{ ...state.primary, credential }, ...state.accounts].sort((a, b) => a.priority - b.priority);
	}

	async summary() {
		const state = this.read();
		const entries = await this.entries(state);
		return {
			auto: state.auto,
			accounts: entries.map(({ name, priority, until, credential }) => ({
				name,
				priority,
				until,
				active: state.active === name,
				primary: state.primary?.name === name,
				// Reject stale dialog actions even if another session reused the name.
				revision: this.revision(credential),
			})),
		};
	}

	// Pi's normal refresh callback runs under the same lock as switch, removal and reauthentication.
	selected(): OAuthCredential | undefined {
		const state = this.read();
		return state.accounts.find((a) => a.name === state.active)?.credential;
	}

	async modify(fn: Parameters<CredentialStore["modify"]>[1], signal?: AbortSignal): Promise<Credential | undefined> {
		return this.update(async (state) => {
			const current = state.accounts.find((a) => a.name === state.active);
			if (!current) throw new Error("Account changed");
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
			}
			return current.credential;
		}, signal);
	}

	async add(credential: OAuthCredential, name?: string, target?: AccountTarget): Promise<"default" | "additional"> {
		if (!this.valid(credential)) throw new Error("Invalid Codex login");
		return this.update(async (state) => {
			const entries = await this.entries(state);
			const existing = entries.find((a) =>
				this.id === CODEX ? a.credential.accountId === credential.accountId : sameLogin(a.credential, credential),
			);
			const replacing = target
				? entries.find((a) => a.name === target.name && this.revision(a.credential) === target.revision)
				: undefined;
			if (
				target &&
				(!replacing || (replacing.credential.accountId && replacing.credential.accountId !== credential.accountId))
			)
				throw new Error("Account changed");
			if (existing && (target ? existing !== replacing : name !== undefined && existing.name !== name))
				throw new Error("Use the existing alias to sign in again");
			const account = replacing ?? existing;
			const alias = account?.name ?? name ?? nextName(state, "account");
			if (!Check(label, alias) || (!account && entries.some((a) => a.name === alias)))
				throw new Error("Invalid or duplicate name");
			if (this.defaults && (!entries.length || (account && account.name === state.primary?.name))) {
				await this.defaults.modify(this.id, async (current) => {
					if (
						account
							? current?.type !== "oauth" ||
								!this.valid(current) ||
								this.revision(current) !== this.revision(account.credential)
							: current !== undefined
					)
						throw new Error("Login changed");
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

	async configure(action: string, name: string, value?: string, expected?: string | null): Promise<void> {
		await this.update(async (state) => {
			const previous = state.active;
			const entries = await this.entries(state);
			// Native logout must target the same active login before and after resolving external changes.
			if (action === "logout" && ((previous && previous !== name) || state.active !== name))
				throw new Error("Account changed");
			if (action === "auto" && this.id === CODEX && (name === "on" || name === "off") && !value) {
				if (expected !== undefined && expected !== (state.primary?.identity ?? null))
					throw new Error("Account changed");
				state.auto = name === "on";
				state.includeDefault = state.auto && entries.length > state.accounts.length;
				return;
			}
			const entry = entries.find((a) => a.name === name);
			if (!entry || (expected !== undefined && expected !== this.revision(entry.credential)))
				throw new Error("Account changed");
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
				if (account === state.primary) {
					await this.defaults!.delete(this.id);
					delete state.primary;
					state.includeDefault = false;
				} else state.accounts = state.accounts.filter((a) => a.name !== name);
				if (state.active === name) state.active = entries.find((a) => a.name !== name)?.name ?? "";
				if (!state.active) state.auto = false;
			} else throw new Error("Invalid account action");
		});
	}

	// Codex alone has a verified pre-stream limit response. Recheck eligibility inside the writer lock.
	async choose(tried: Set<string>, signal?: AbortSignal) {
		signal?.throwIfAborted();
		const credential = await this.update(async (state) => {
			const entries = await this.entries(state);
			// Existing auto settings predate default-account participation. Do not expand that consent.
			const eligible = entries.filter(
				(a) => a.name === state.active || (state.auto && (state.includeDefault || a.name !== state.primary?.name)),
			);
			const ready = eligible.filter((a) => a.until <= Date.now() && !tried.has(String(a.credential.accountId)));
			const account = ready.find((a) => a.name === state.active) ?? ready[0];
			if (!account || (tried.size && !state.auto)) {
				const reset = Math.min(...eligible.filter((a) => a.until > Date.now()).map((a) => a.until));
				const when = Number.isFinite(reset) ? ` Earliest reset: ${new Date(reset).toISOString()}.` : "";
				throw new Error(`Codex account paused.${when} Review prior tool effects before continuing.`);
			}
			let current = account.credential;
			const refresh = async (stored: Credential | undefined) => {
				signal?.throwIfAborted();
				if (stored?.type !== "oauth" || stored.accountId !== current.accountId) throw new Error("Account changed");
				if (stored.expires > Date.now() + 300000) return stored;
				const next = await this.oauth.refresh(stored, AbortSignal.timeout(15000));
				if (!this.valid(next) || next.accountId !== current.accountId || next.expires <= Date.now())
					throw new Error("Invalid Codex refresh");
				return next;
			};
			if (current.expires <= Date.now() + 300000) {
				try {
					if (account.name === state.primary?.name) {
						const next = await this.defaults!.modify(this.id, refresh);
						if (next?.type !== "oauth") throw new Error("Account changed");
						current = next;
					} else current = account.credential = await refresh(current);
				} catch {
					signal?.throwIfAborted();
					throw new Error("Codex account unavailable. Check /accounts or sign in again with /accounts add.");
				}
			}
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
			for (const entry of await this.entries(state)) {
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
