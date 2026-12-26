import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	buildAuthorizationUrl,
	exchangeAuthorizationCode,
	type GenericOAuthProviderConfig,
	generatePkcePair,
	loadOAuthProvidersFile,
	refreshOAuthCredentials,
} from "../src/oauth-provider.ts";

const SAMPLE_CONFIG: GenericOAuthProviderConfig = {
	id: "acme-ai",
	name: "Acme AI",
	baseUrl: "https://api.acme.test/v1",
	authorizationUrl: "https://auth.acme.test/authorize",
	tokenUrl: "https://auth.acme.test/token",
	clientId: "acme-cli",
	scopes: ["openid", "models:read"],
	extraAuthParams: { audience: "https://api.acme.test" },
	models: [{ id: "acme-1", name: "Acme 1" }],
};

describe("generic OAuth2/PKCE provider", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "lyra-oauth-test-"));
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("generates PKCE S256 verifier/challenge and builds a valid authorization URL", () => {
		const pkce = generatePkcePair();
		expect(pkce.verifier.length).toBeGreaterThanOrEqual(40);
		expect(pkce.challenge.length).toBeGreaterThanOrEqual(40);
		expect(pkce.challenge).not.toBe(pkce.verifier);

		const url = new URL(
			buildAuthorizationUrl(SAMPLE_CONFIG, {
				redirectUri: "http://127.0.0.1:1455/callback",
				state: "state-123",
				codeChallenge: pkce.challenge,
			}),
		);
		expect(url.origin + url.pathname).toBe("https://auth.acme.test/authorize");
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("client_id")).toBe("acme-cli");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
		expect(url.searchParams.get("code_challenge")).toBe(pkce.challenge);
		expect(url.searchParams.get("state")).toBe("state-123");
		expect(url.searchParams.get("scope")).toBe("openid models:read");
		expect(url.searchParams.get("audience")).toBe("https://api.acme.test");
	});

	it("exchanges authorization code and refreshes tokens", async () => {
		const calls: Array<{ url: string; body: string }> = [];
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), body: String(init?.body ?? "") });
			const isRefresh = String(init?.body ?? "").includes("grant_type=refresh_token");
			return new Response(
				JSON.stringify({
					access_token: isRefresh ? "access-refreshed" : "access-initial",
					refresh_token: isRefresh ? "refresh-2" : "refresh-1",
					expires_in: 3600,
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as typeof fetch;

		const creds = await exchangeAuthorizationCode(
			SAMPLE_CONFIG,
			{ code: "code-xyz", redirectUri: "http://127.0.0.1:1455/callback", codeVerifier: "verifier-1" },
			mockFetch,
		);
		expect(creds.access).toBe("access-initial");
		expect(creds.refresh).toBe("refresh-1");
		expect(creds.expires).toBeGreaterThan(Date.now());
		expect(calls[0].body).toContain("grant_type=authorization_code");
		expect(calls[0].body).toContain("code_verifier=verifier-1");

		const refreshed = await refreshOAuthCredentials(SAMPLE_CONFIG, creds, mockFetch);
		expect(refreshed.access).toBe("access-refreshed");
		expect(refreshed.refresh).toBe("refresh-2");
		expect(calls[1].body).toContain("grant_type=refresh_token");
	});

	it("loads and validates oauth-providers.json from agentDir", () => {
		expect(loadOAuthProvidersFile(tempDir)).toEqual({ providers: [], errors: [] });

		writeFileSync(join(tempDir, "oauth-providers.json"), JSON.stringify([SAMPLE_CONFIG]), "utf-8");
		const loaded = loadOAuthProvidersFile(tempDir);
		expect(loaded.errors).toEqual([]);
		expect(loaded.providers).toHaveLength(1);
		expect(loaded.providers[0].id).toBe("acme-ai");

		writeFileSync(join(tempDir, "oauth-providers.json"), JSON.stringify([{ id: "" }]), "utf-8");
		const invalid = loadOAuthProvidersFile(tempDir);
		expect(invalid.providers).toEqual([]);
		expect(invalid.errors.length).toBeGreaterThan(0);
	});
});
