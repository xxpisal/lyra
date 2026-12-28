// Exercise Pi's real Codex adapter with a mocked HTTP boundary and no Pi login.
import { createModels, type FetchFunction } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { describe, expect, it, vi } from "vitest";
import { pooledCodexProvider } from "../src/codex-provider.ts";

const context = { messages: [] };

function setup() {
	const fetch = vi.fn<FetchFunction>();
	vi.stubGlobal("fetch", fetch);
	const choose = vi.fn(async (tried: Set<string>, signal?: AbortSignal) => {
		signal?.throwIfAborted();
		const accountId = ["a", "b"].find((id) => !tried.has(id));
		if (!accountId) throw new Error("Pool paused");
		return { type: "oauth" as const, accountId, access: `secret-${accountId}`, refresh: "refresh", expires: 1 };
	});
	const limited = vi.fn(async (_id: string, _until: number) => {});
	const provider = pooledCodexProvider({ choose, limited }, openaiCodexProvider());
	const models = createModels({
		credentials: {
			read: async () => ({ type: "oauth", access: "unused", refresh: "unused", expires: Date.now() + 3600000 }),
			list: vi.fn(),
			modify: vi.fn(),
			delete: vi.fn(),
		},
	});
	models.setProvider(provider);
	const model = provider.getModels()[0];
	return { models, model, choose, limited, fetch };
}

describe("pooledCodexProvider", () => {
	it("uses the selected OAuth login and retries the same SSE POST with the next account before output", async () => {
		const { models, model, choose, limited, fetch } = setup();
		expect(await models.getAvailable(model.provider)).toContain(model);
		const auth = await models.getAuth(model);
		expect(auth?.auth.apiKey).toBeTruthy();
		expect(choose).not.toHaveBeenCalled();
		const reset = Math.ceil(Date.now() / 1000) + 3600;
		fetch
			.mockResolvedValueOnce(
				Response.json({ error: { type: "usage_limit_reached", resets_at: reset } }, { status: 429 }),
			)
			.mockResolvedValueOnce(
				new Response('data: {"type":"response.completed","response":{"status":"completed"}}\n\n'),
			);
		const callerFetch = vi.fn<FetchFunction>();
		const result = await models
			.streamSimple(model, context, {
				transport: "websocket",
				fetch: callerFetch,
				apiKey: "override",
				headers: { authorization: "wrong", "chatgpt-account-id": "wrong" },
			})
			.result();
		expect(result.errorMessage).toBeUndefined();
		expect(result.stopReason).toBe("stop");
		expect(callerFetch).not.toHaveBeenCalled();
		expect(limited.mock.calls).toEqual([["a", reset * 1000]]);
		expect(fetch).toHaveBeenCalledTimes(2);
		for (const [index, id] of ["a", "b"].entries()) {
			const [url, init] = fetch.mock.calls[index];
			expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
			expect(init?.redirect).toBe("error");
			expect(init?.body).toBe(fetch.mock.calls[0][1]?.body);
			const headers = new Headers(init?.headers);
			expect(headers.get("Authorization")).toBe(`Bearer secret-${id}`);
			expect(headers.get("ChatGPT-Account-Id")).toBe(id);
		}
	});

	it.each([
		[429, { error: { code: "rate_limit_exceeded", message: "usage_limit_reached" } }],
		[429, "usage_limit_reached"],
		[429, { error: { code: "usage_limit_reached", type: "rate_limit_exceeded" } }],
		[403, { error: { code: "usage_limit_reached" } }],
		[500, { error: { type: "usage_limit_reached" } }],
	])("does not rotate on %i %j", async (status, body) => {
		const { models, model, choose, limited, fetch } = setup();
		fetch.mockResolvedValueOnce(Response.json(body, { status }));
		const result = await models.stream(model, context, { maxRetries: 3 }).result();
		expect(result.stopReason).toBe("error");
		expect(choose).toHaveBeenCalledTimes(1);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(limited).not.toHaveBeenCalled();
	});

	it("rejects other destinations before pool or HTTP access", async () => {
		const { models, model, choose, fetch } = setup();
		const result = await models
			.stream({ ...model, baseUrl: "https://chatgpt.com.example.org/backend-api" }, context)
			.result();
		expect(result.errorMessage).toContain("Unexpected Codex destination");
		expect(choose).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});
});
