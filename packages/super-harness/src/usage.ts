// Combine active-branch counters with independent, on-demand account lookups.
import type { Credential, CredentialInfo, Provider } from "@earendil-works/pi-ai";
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { CODEX, type ProviderAccounts } from "./account-store.ts";
import { liveUsage } from "./live-usage.ts";

interface SessionAccounts {
	stores: ReadonlyMap<string, ProviderAccounts>;
	inventory(): Promise<readonly CredentialInfo[]>;
	raw(id: string): Promise<Credential | undefined>;
	pooledCodex?: Provider;
}

const aliases = new Map([
	["codex", CODEX],
	["gemini", "google"],
]);
const endpoints = new Map([
	[CODEX, "https://chatgpt.com/backend-api"],
	["anthropic", "https://api.anthropic.com"],
	["openrouter", "https://openrouter.ai/api/v1"],
	["deepseek", "https://api.deepseek.com"],
]);
const keyVariables = new Map([
	["openrouter", "OPENROUTER_API_KEY"],
	["deepseek", "DEEPSEEK_API_KEY"],
]);
const noAccounts = "No Codex accounts. Use /login or /accounts add <name>.";
const unsafe = "No live quota: requires a verified built-in provider and direct credential.";

export async function providerUsage(args: string, ctx: ExtensionContext, session: SessionAccounts): Promise<string> {
	const registry = ctx.modelRegistry;
	const providers = new Map(registry.getProviders().map((p) => [p.id, p]));
	const totals = new Map<string, number>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const { provider, usage } = entry.message;
		const tokens = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		totals.set(provider, (totals.get(provider) ?? 0) + (Number.isSafeInteger(tokens) && tokens > 0 ? tokens : 0));
	}
	const inventory = await session.inventory().catch(() => undefined);
	const ids = new Set(totals.keys());
	for (const entry of inventory ?? []) ids.add(entry.providerId);
	for (const [id, provider] of providers) {
		const status = registry.getProviderAuthStatus(id);
		if (
			status.configured ||
			status.source ||
			// models.json also defines local providers without a key.
			(!provider.chatApis && provider.auth.apiKey?.check) ||
			registry.getRegisteredProviderConfig(id) ||
			registry.getRegisteredNativeProvider(id)
		)
			ids.add(id);
	}
	for (const [id, store] of session.stores) {
		try {
			if (store.enabled()) ids.add(id);
		} catch {
			ids.add(id);
		}
	}
	const query = args.trim();
	if (query) {
		const id = ids.has(query) ? query : (aliases.get(query.toLowerCase()) ?? query);
		if (!ids.has(id) && !providers.has(id)) return "Unknown provider. Usage: /usage [provider]";
		ids.clear();
		ids.add(id);
	}
	const sections = await Promise.all(
		[...ids].sort().map(async (id) => {
			const provider = providers.get(id);
			const name = provider && provider.name !== id ? `${provider.name} (${id})` : id;
			const title = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, 150);
			const tokens = totals.get(id) ?? 0;
			let remote = "No live quota: check the provider dashboard.";
			if (provider) {
				try {
					remote = await remoteUsage(provider, registry, session, inventory);
				} catch {
					remote = "unavailable. Check private account storage.";
				}
			}
			return `${title} · Current session: ${tokens} tokens\n${remote}`;
		}),
	);
	return sections.join("\n\n") || `No configured providers. ${noAccounts}`;
}

async function remoteUsage(
	provider: Provider,
	registry: ModelRegistry,
	session: SessionAccounts,
	inventory?: readonly CredentialInfo[],
): Promise<string> {
	const { id } = provider;
	if (id === "google") return "No live quota: check project quotas in Google AI Studio or Cloud Console.";
	if (id === "openai")
		return "No live quota: check the OpenAI dashboard for API usage or use /usage codex for Codex OAuth.";
	const endpoint = endpoints.get(id);
	if (!endpoint) return "No live quota: check the provider dashboard.";
	const native = registry.getRegisteredNativeProvider(id);
	// Pi's built-ins declare chat APIs; models.json compositions do not. Reject even same-host overlays.
	if (
		!inventory ||
		!provider.chatApis?.length ||
		provider.baseUrl !== endpoint ||
		provider.headers ||
		registry.getRegisteredProviderConfig(id) ||
		(native && native !== session.pooledCodex) ||
		registry.getError()
	)
		return unsafe;
	const status = registry.getProviderAuthStatus(id);
	const store = session.stores.get(id);
	const slot = inventory.find((entry) => entry.providerId === id);
	if (id === CODEX) {
		if (!store || (status.source && status.source !== "stored")) return unsafe;
		const rows = await store.usage(inventory);
		if (!rows.length) return noAccounts;
		const lines = rows.map(
			({ active, name, primary, quota }) =>
				`${active ? "* " : ""}${name}${primary ? " (/login)" : ""}${active ? " (active)" : ""}\n  ${quota}`,
		);
		return ["Codex Usage · Remaining · Resets in Phnom Penh (UTC+7)", ...lines].join("\n\n");
	}
	if (!status.configured) return unsafe;
	if (id === "anthropic" && (status.source !== "stored" || slot?.type === "api_key"))
		return "No live quota: requires Claude subscription OAuth, not an API key.";
	if (status.source === "environment" && !slot && !store?.enabled()) {
		const variable = keyVariables.get(id);
		if (variable && status.label === variable) return liveUsage(id, { type: "api_key", key: process.env[variable] });
	}
	if (status.source !== "stored") return unsafe;
	const selected = store?.selected();
	if (selected) return slot?.type === "api_key" ? unsafe : liveUsage(id, selected);
	if (!slot || (slot.type === "api_key" && store?.enabled())) return unsafe;
	// read() and registry auth resolution may execute commands or refresh OAuth.
	const credential = await session.raw(id);
	if (!credential || credential.type !== slot.type || (credential.type === "oauth" && !store?.valid(credential)))
		return unsafe;
	return liveUsage(id, credential);
}
