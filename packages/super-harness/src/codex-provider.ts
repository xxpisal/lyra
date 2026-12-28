// Keep pooled credentials inside the Codex HTTP transport, out of Pi's model auth.
import type { FetchFunction, OAuthCredential, Provider } from "@earendil-works/pi-ai";

type CodexProvider = Provider<"openai-codex-responses">;

interface CodexPool {
	choose(tried: Set<string>, signal?: AbortSignal): Promise<OAuthCredential & { accountId: string }>;
	limited(id: string, untilMs: number): Promise<void>;
}

// Pi decodes this claim before invoking fetch, even for SSE. Neither value is sent.
const claim = { "https://api.openai.com/auth": { chatgpt_account_id: "pool" } };
const apiKey = `pool.${Buffer.from(JSON.stringify(claim)).toString("base64")}.placeholder`;
const endpoint = "https://chatgpt.com/backend-api/codex/responses";

/** Wrap Pi's Codex provider while the account pool is enabled. */
export function pooledCodexProvider(pool: CodexPool, base: CodexProvider): CodexProvider {
	const fetch: FetchFunction = async (input, init) => {
		// Pi posts a replayable string or compressed byte array. Never forward a Request or follow redirects.
		if (input !== endpoint || init?.method !== "POST") throw new Error("Unexpected Codex destination");
		const tried = new Set<string>();
		const signal = init.signal ?? undefined;
		for (;;) {
			signal?.throwIfAborted();
			const { accountId, access } = await pool.choose(tried, signal);
			tried.add(accountId);
			const headers = new Headers(init.headers);
			headers.set("Authorization", `Bearer ${access}`);
			headers.set("ChatGPT-Account-Id", accountId);
			const response = await globalThis.fetch(endpoint, { ...init, headers, redirect: "error" });
			if (response.status !== 429) return response;
			const until = await usageReset(response);
			if (until === undefined) return response;
			await pool.limited(accountId, until);
		}
	};
	const transport = { apiKey, fetch, transport: "sse", maxRetries: 0 } as const;
	return {
		...base,
		auth: {
			apiKey: { name: "Codex account pool", resolve: async () => ({ auth: { apiKey } }) },
			// Pi selects OAuth instead of ambient auth if a login is already stored.
			oauth: base.auth.oauth && { ...base.auth.oauth, toAuth: async () => ({ apiKey }) },
		},
		stream: (model, context, options) =>
			base.stream<"openai-codex-responses">(model, context, { ...options, ...transport }),
		streamSimple: (model, context, options) => base.streamSimple(model, context, { ...options, ...transport }),
	};
}

async function usageReset(response: Response): Promise<number | undefined> {
	// Leave unrelated errors readable by Pi's own error parser.
	const body: unknown = await response
		.clone()
		.json()
		.catch(() => undefined);
	if (!body || typeof body !== "object" || !("error" in body)) return;
	const error = body.error;
	if (!error || typeof error !== "object") return;
	const code = "code" in error ? error.code : undefined;
	const type = "type" in error ? error.type : undefined;
	if ((code ?? type) !== "usage_limit_reached") return;

	const now = Date.now();
	const at = "resets_at" in error ? error.resets_at : undefined;
	const after = "resets_in_seconds" in error ? error.resets_in_seconds : undefined;
	const retry = response.headers.get("retry-after");
	const until = Math.max(
		typeof at === "number" ? at * 1000 : 0,
		typeof after === "number" ? now + after * 1000 : 0,
		retry ? (Number.isFinite(Number(retry)) ? now + Number(retry) * 1000 : Date.parse(retry) || 0) : 0,
	);
	return until > now && until <= 8.64e15 ? until : now + 60_000;
}
