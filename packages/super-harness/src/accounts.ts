// Lyra's OAuth branch of /login and the /accounts command share one session-local manager.
import type { CredentialStore } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { type AccountTarget, CODEX, label, ProviderAccounts } from "./account-store.ts";
import { pooledCodexProvider } from "./codex-provider.ts";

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
	let wrapped = false;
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
		if (wrapped === enabled) return;
		if (enabled) registry.registerProvider(pooledCodexProvider(codex, openaiCodexProvider()));
		else registry.unregisterProvider(CODEX);
		wrapped = enabled;
	}
	function changed(id: string) {
		if (id === CODEX) syncTransport();
		onChange();
	}
	registry.setAccountStore((base) => {
		for (const { id, auth } of registry.getProviders()) {
			if (auth.oauth) stores.set(id, new ProviderAccounts(agentDir, auth.oauth, id, base));
		}
		// Pi still performs credential checks, locked refresh and provider-specific toAuth conversion.
		const overlay: CredentialStore = {
			async read(id, options) {
				options?.signal?.throwIfAborted();
				return stores.get(id)?.selected() ?? base.read(id, options);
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
				const account = store && (await store.summary()).accounts.find((a) => a.active);
				options?.signal?.throwIfAborted();
				if (!store || !account) return base.delete(id, options);
				await store.configure("logout", account.name, undefined, account.revision);
				// Native logout refreshes the registry itself after deletion.
				changed(id);
			},
		};
		return overlay;
	});
	syncTransport();
	return { stores, changed };
}

async function groups(
	stores: Map<string, ProviderAccounts>,
	ctx: ExtensionContext,
	providerId?: string,
): Promise<Group[]> {
	const result: Group[] = [];
	for (const store of stores.values()) {
		if (providerId && providerId !== store.id) continue;
		const provider = ctx.modelRegistry.getProvider(store.id);
		if (!provider?.auth.oauth) continue;
		try {
			result.push({ name: provider.name, store, ...(await store.summary()) });
		} catch {
			ctx.ui.notify(`${provider.name}: accounts unavailable. Check private account storage.`, "warning");
		}
	}
	return result.sort((a, b) => a.name.localeCompare(b.name));
}

function list(groups: Group[]) {
	const lines: string[] = [];
	for (const group of groups) {
		if (!group.accounts.length && group.store.id !== CODEX) continue;
		const codex = group.store.id === CODEX;
		lines.push(`${group.name}${codex ? ` — auto ${group.auto ? "on" : "off"}` : ""}`);
		if (codex)
			lines.push(`Codex OAuth (/login): ${group.accounts.some((a) => a.primary) ? "signed in" : "not configured"}`);
		if (!group.accounts.length) lines.push("No accounts. Use /login or /accounts add <name>.");
		lines.push(...group.accounts.map(formatAccount));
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
	const selection = providerId
		? add
		: await ui.select("Accounts · * active · lower rank first", [add, ...rows.map((row) => row.text)]);
	if (!selection) return;
	if (selection === add) {
		const choices = groups.map((g) => `${g.name} (${g.store.id})`);
		const choice = providerId ? undefined : await ui.select("Select account provider", choices);
		const group = providerId
			? groups.find((g) => g.store.id === providerId)
			: choice
				? groups[choices.indexOf(choice)]
				: undefined;
		if (!group) return;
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
	} else {
		if (
			action === "Remove" &&
			!(await ui.confirm(
				title,
				account.primary ? "Remove this shared /login credential from Pi and Lyra?" : "Remove this login?",
			))
		)
			return;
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
	ui.notify(`${title}: ${action} complete`, "info");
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
	await login(store.id, async (credential) => {
		const destination = await store.add(credential, name, target);
		await changed(store.id);
		return destination;
	});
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
			if (!action && ctx.hasUI) return await manage(ctx, await groups(stores, ctx, providerId), changed, providerId);
			const codex = stores.get(CODEX);
			if (action === "add" && codex && !rank && ctx.hasUI && (!name || Check(label, name))) {
				return await signIn(ctx, codex, changed, name);
			}
			if (action && action !== "list") {
				if (!codex || !name || extra || action === "logout") throw new Error(usage);
				await codex.configure(action, name, rank);
				await changed(CODEX);
			}
			ctx.ui.notify(list(await groups(stores, ctx)), "info");
		} catch {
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
	return () => (child) => {
		child.on("session_start", async (_, ctx) => {
			const registry = ctx.modelRegistry;
			accountStore(registry, agentDir, onChange);
			await registry.refresh({ allowNetwork: false });
		});
	};
}
