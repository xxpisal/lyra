// Lyra's OAuth branch of /login and the /accounts command share one session-local manager.
import { isDeepStrictEqual } from "node:util";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { AccountError, type AccountTarget, CODEX, label, ProviderAccounts } from "./account-store.ts";
import { pooledCodexProvider } from "./codex-provider.ts";
import { providerUsage } from "./usage.ts";

const usage = "/accounts [list | add [name] | switch <name> | remove <name> | priority <name> <rank> | auto on|off]";
const add = "Add another account";
type Group = Awaited<ReturnType<ProviderAccounts["summary"]>> & { store: ProviderAccounts; name: string };
type Account = Group["accounts"][number];

function formatAccount(account: Account): string {
	const cooldown = account.until > Date.now() ? ` until ${new Date(account.until).toISOString()}` : "";
	return `${account.active ? "*" : "-"} ${account.name} rank ${account.priority}${cooldown}${account.primary ? " (/login)" : ""}`;
}

function accountStore(registry: ModelRegistry, agentDir: string | undefined, onChange: () => void) {
	const stores = new Map<string, ProviderAccounts>();
	const warned = new Set<string>();
	let defaults: CredentialStore;
	let wrapped: ReturnType<typeof pooledCodexProvider> | undefined;
	function syncTransport() {
		const codex = stores.get(CODEX);
		if (!codex) return;
		let enabled: boolean;
		try {
			enabled = codex.enabled();
		} catch {
			// Keep the overlay installed: reads must still reject, not fall back to Pi's login.
			return;
		}
		if (Boolean(wrapped) === enabled) return;
		const next = enabled ? pooledCodexProvider(codex, openaiCodexProvider()) : undefined;
		if (next) registry.registerProvider(next);
		else registry.unregisterProvider(CODEX);
		wrapped = next;
	}
	function changed(id: string) {
		if (id === CODEX) syncTransport();
		onChange();
	}
	registry.setAccountStore((base) => {
		defaults = base;
		for (const { id, auth } of registry.getProviders()) {
			if (auth.oauth) stores.set(id, new ProviderAccounts(agentDir, auth.oauth, id, base));
		}
		// Pi still performs credential checks, locked refresh and provider-specific toAuth conversion.
		const overlay: CredentialStore = {
			async read(id, options) {
				options?.signal?.throwIfAborted();
				const store = stores.get(id);
				const selected = store?.selected();
				if (selected) return selected;
				const current = await base.read(id, options);
				if (store && current?.type === "oauth" && !store.valid(current))
					throw new AccountError("Invalid OAuth login. Review /accounts.");
				return current;
			},
			async list(options) {
				const entries = new Map((await base.list(options)).map((e) => [e.providerId, e]));
				for (const [id, store] of stores) {
					try {
						if (store.selected()) entries.set(id, { providerId: id, type: "oauth" });
					} catch {
						entries.delete(id);
					}
				}
				return [...entries.values()];
			},
			modify(id, fn, options) {
				const store = stores.get(id);
				if (!store) return base.modify(id, fn, options);
				if (store.selected()) return store.modify(fn, options?.signal);
				return base.modify(
					id,
					async (current) => {
						const next = await fn(current);
						if (current && next && current.type !== next.type)
							throw new Error("Remove the existing credential before changing authentication methods");
						return next;
					},
					options,
				);
			},
			async delete(id, options) {
				const store = stores.get(id);
				if (!store) return base.delete(id, options);
				const inventory = await base.list(options);
				const type = inventory.find((entry) => entry.providerId === id)?.type;
				// Snapshot the raw key before summarizing. A read could execute a configured command.
				const key =
					type === "api_key" ? structuredClone(await base.modify(id, async () => undefined, options)) : undefined;
				const summary = await store.summary(inventory);
				options?.signal?.throwIfAborted();
				const account = summary.accounts.find((a) => a.active);
				if (!account) {
					if (summary.invalid.length || summary.accounts.length)
						throw new AccountError("Review /accounts before logging out.");
					if (!type) return;
					const removed =
						key?.type === "api_key" &&
						(await base.deleteIf?.(id, (current) => isDeepStrictEqual(current, key), options));
					if (!removed) throw new AccountError("Account changed. Reopen /accounts.");
					return;
				}
				await account.remove("logout");
				// Native logout refreshes the registry itself after deletion.
				changed(id);
			},
		};
		return overlay;
	});
	syncTransport();
	return {
		stores,
		changed,
		warned,
		inventory: () => defaults.list({ signal: AbortSignal.timeout(15000) }),
		raw: (id: string) => defaults.modify(id, async () => undefined, { signal: AbortSignal.timeout(15000) }),
		get pooledCodex() {
			return wrapped;
		},
	};
}

async function groups(
	session: ReturnType<typeof accountStore>,
	ctx: ExtensionContext,
	providerId?: string,
): Promise<Group[]> {
	const result: Group[] = [];
	const unavailable: string[] = [];
	const { stores, warned } = session;
	// One metadata snapshot per menu. Mutations always resolve the slot again under lock.
	const inventory = await session.inventory();
	for (const store of stores.values()) {
		if (providerId && providerId !== store.id) continue;
		const provider = ctx.modelRegistry.getProvider(store.id);
		if (!provider?.auth.oauth) continue;
		try {
			result.push({ name: provider.name, store, ...(await store.summary(inventory)) });
			warned.delete(store.id);
		} catch {
			if (providerId || !warned.has(store.id)) unavailable.push(provider.name);
			warned.add(store.id);
		}
	}
	if (unavailable.length)
		ctx.ui.notify(`${unavailable.join(", ")}: accounts unavailable. Check private account storage.`, "warning");
	return result.sort((a, b) => a.name.localeCompare(b.name));
}

function list(groups: Group[]) {
	const lines: string[] = [];
	for (const group of groups) {
		if (!group.accounts.length && !group.invalid.length && group.store.id !== CODEX) continue;
		const codex = group.store.id === CODEX;
		lines.push(`${group.name}${codex ? ` — auto ${group.auto ? "on" : "off"}` : ""}`);
		if (codex)
			lines.push(`Codex OAuth (/login): ${group.accounts.some((a) => a.primary) ? "signed in" : "not configured"}`);
		if (!group.accounts.length && !group.invalid.length)
			lines.push("No accounts. Use /login or /accounts add <name>.");
		lines.push(...group.accounts.map(formatAccount));
		for (const account of group.invalid)
			lines.push(
				`${account.active ? "*" : "-"} ${account.name}: invalid OAuth login. Review /accounts to remove it.`,
			);
	}
	return [...lines, "* active · lower rank first", usage].join("\n");
}

async function manage(
	ctx: ExtensionContext,
	groups: Group[],
	changed: (id: string) => Promise<void>,
	providerId?: string,
) {
	const ui = ctx.ui;
	const rows = groups.flatMap((group) =>
		group.accounts.map((account) => ({ group, account, text: `${group.name} · ${formatAccount(account)}` })),
	);
	const invalid = groups.flatMap((group) =>
		group.invalid.map((account) => ({
			group,
			account,
			text: `${group.name} (${group.store.id}) · ${account.name} · Remove invalid OAuth login${account.primary ? " (shared /login)" : ""}`,
		})),
	);
	const selection =
		providerId && !invalid.length
			? add
			: await ui.select("Accounts · * active · lower rank first", [
					add,
					...rows.map((row) => row.text),
					...invalid.map((row) => row.text),
				]);
	if (!selection) return;
	const repair = invalid.find((row) => row.text === selection);
	if (repair) {
		const { group, account, text } = repair;
		if (
			!(await ui.confirm(
				text,
				account.primary
					? "Remove this invalid shared /login credential from Pi and Lyra?"
					: "Remove only this invalid Lyra alias?",
			))
		)
			return;
		await account.remove();
		await changed(group.store.id);
		ui.notify(`${group.name} · ${account.name}: invalid login removed`, "info");
		return;
	}
	if (selection === add) {
		const choices = groups.map((g) => `${g.name} (${g.store.id})`);
		const choice = providerId ? undefined : await ui.select("Select account provider", choices);
		const group = providerId
			? groups.find((g) => g.store.id === providerId)
			: choice
				? groups[choices.indexOf(choice)]
				: undefined;
		if (!group) return;
		if (group.loginIssue) return ui.notify(`${group.name}: ${group.loginIssue}`, "warning");
		const name = await ui.input(
			`Name for ${group.name} account (letters, digits, _ or -)`,
			group.accounts.length ? "work" : "default",
		);
		if (name === undefined) return;
		if (!Check(label, name) || group.accounts.some((a) => a.name === name)) {
			ui.notify("Choose a unique 1–32 character name. To sign in again, select an existing account.", "warning");
			return;
		}
		await signIn(ctx, group.store, changed, name);
		return;
	}
	const row = rows.find((r) => r.text === selection);
	if (!row) return;
	const { group, account } = row;
	const { store } = group;
	const title = `${group.name} · ${account.name}`;
	const toggle = `${group.auto ? "Disable" : "Enable"} automatic failover`;
	const action = await ui.select(title, [
		"Switch",
		"Rename",
		"Set priority",
		"Reauthenticate",
		"Remove",
		...(store.id === CODEX ? [toggle] : []),
	]);
	if (!action) return;
	if (action === "Reauthenticate") {
		if (group.loginIssue) return ui.notify(`${group.name}: ${group.loginIssue}`, "warning");
		if (
			await ui.confirm(
				title,
				"Replace this login? Sign in with the same account. Some providers cannot verify identity.",
			)
		)
			await signIn(ctx, store, changed, account.name, account);
		return;
	}
	if (action === toggle) {
		if (
			!group.auto &&
			!(await ui.confirm(
				title,
				"Allow the same request and conversation to be sent to another Codex account on a confirmed usage limit before output? Only enable for accounts authorized for this project.",
			))
		)
			return;
		const primary = group.accounts.find((a) => a.primary);
		await store.configure("auto", group.auto ? "off" : "on", undefined, primary?.revision ?? null);
	} else if (action === "Remove") {
		if (
			!(await ui.confirm(
				title,
				account.primary ? "Remove this shared /login credential from Pi and Lyra?" : "Remove this login?",
			))
		)
			return;
		await account.remove("remove");
	} else {
		const value =
			action === "Rename"
				? await ui.input("New account name")
				: action === "Set priority"
					? await ui.input("Rank (0–999999, lower first)")
					: undefined;
		if ((action === "Rename" || action === "Set priority") && value === undefined) return;
		await store.configure(
			action === "Set priority" ? "priority" : action.toLowerCase(),
			account.name,
			value,
			account.revision,
		);
	}
	await changed(store.id);
	if (action === "Switch" && account.until > Date.now()) {
		ui.notify(`${title}: selected, but paused until ${new Date(account.until).toISOString()}.`, "warning");
	} else ui.notify(`${title}: ${action} complete`, "info");
}

async function signIn(
	ctx: ExtensionContext,
	store: ProviderAccounts,
	changed: (id: string) => Promise<void>,
	name?: string,
	target?: AccountTarget,
) {
	const login = ctx.modelRegistry.loginOAuthAccount;
	if (!login) throw new Error("Login needs the interactive dialog");
	let failure: AccountError | undefined;
	try {
		await login(store.id, async (credential) => {
			try {
				const destination = await store.add(credential, name, target);
				await changed(store.id);
				return destination;
			} catch (error) {
				if (error instanceof AccountError) failure = error;
				throw error;
			}
		});
	} catch (error) {
		if (!failure) throw error;
	} finally {
		// The native dialog handles provider errors itself. Never echo provider or filesystem messages.
		if (failure)
			ctx.ui.notify(`${ctx.modelRegistry.getProviderDisplayName(store.id)}: ${failure.message}`, "warning");
	}
}

export function registerAccounts(
	pi: ExtensionAPI,
	agentDir: string | undefined,
	onChange: () => void,
): () => ExtensionFactory {
	let session: ReturnType<typeof accountStore>;
	async function run(args: string, ctx: ExtensionContext, providerId?: string) {
		const [action, name, rank, extra] = args.trim().split(/\s+/);
		const registry = ctx.modelRegistry;
		const { stores, changed: invalidate } = session;
		const changed = async (id: string) => {
			invalidate(id);
			await registry.refresh({ providers: [id], allowNetwork: false });
		};
		try {
			if (!action && ctx.hasUI)
				return await manage(ctx, await groups(session, ctx, providerId), changed, providerId);
			const codex = stores.get(CODEX);
			if (action === "add" && codex && !rank && ctx.hasUI && (!name || Check(label, name))) {
				const [group] = await groups(session, ctx, CODEX);
				if (!group) return;
				if (group.loginIssue) return ctx.ui.notify(`${group.name}: ${group.loginIssue}`, "warning");
				return await signIn(ctx, codex, changed, name);
			}
			if (action && action !== "list") {
				if (!codex || !name || extra || action === "logout") throw new Error(usage);
				await codex.configure(action, name, rank);
				await changed(CODEX);
			}
			ctx.ui.notify(list(await groups(session, ctx)), "info");
		} catch (error) {
			if (error instanceof AccountError) return ctx.ui.notify(error.message, "warning");
			ctx.ui.notify(
				`Account change failed or cancelled. Check login, unique names and private storage. ${usage}`,
				"warning",
			);
		}
	}
	pi.on("session_start", async (_, ctx) => {
		const registry = ctx.modelRegistry;
		session = accountStore(registry, agentDir, onChange);
		registry.accountMenu = (id) => run("", ctx, id);
		await registry.refresh({ allowNetwork: false });
	});
	pi.registerCommand("accounts", { description: usage, handler: (args, ctx) => run(args, ctx) });
	pi.registerCommand("usage", {
		description: "/usage [provider] · session tokens and supported live quotas",
		handler: async (args, ctx) => {
			try {
				ctx.ui.notify(await providerUsage(args, ctx, session), "info");
			} catch {
				ctx.ui.notify("Usage unavailable. Check session and account storage.", "warning");
			}
		},
	});
	return () => (child) => {
		child.on("session_start", async (_, ctx) => {
			const registry = ctx.modelRegistry;
			accountStore(registry, agentDir, onChange);
			await registry.refresh({ allowNetwork: false });
		});
	};
}
