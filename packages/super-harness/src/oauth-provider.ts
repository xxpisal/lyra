import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai/oauth";
import {
	type ExtensionAPI,
	type ExtensionFactory,
	getAgentDir,
	type ProviderConfig,
	type ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import { arr, bool, compile, int, map, obj, opt, str } from "@earendil-works/pi-schema";

/** Declarative configuration for a generic OAuth 2.0 + PKCE OpenAI-compatible provider. */
export interface GenericOAuthProviderConfig {
	/** Unique provider slug (e.g. "my-company-ai"). */
	id: string;
	/** Display name shown in `/login` and `lyra auth login`. */
	name: string;
	/** OpenAI-compatible (or custom) API base URL, e.g. `https://api.example.com/v1`. */
	baseUrl: string;
	/** Wire API protocol. Default: `"openai-completions"`. */
	api?: string;
	/** OAuth 2.0 authorization endpoint URL. */
	authorizationUrl: string;
	/** OAuth 2.0 token endpoint URL. */
	tokenUrl: string;
	/** Public or confidential OAuth client ID. */
	clientId: string;
	/** Optional OAuth client secret (omit for public PKCE clients). */
	clientSecret?: string;
	/** OAuth scopes to request. */
	scopes?: string[];
	/** Local loopback callback port. Default: `1455` (0 picks an ephemeral port). */
	redirectPort?: number;
	/** Callback path on `127.0.0.1`. Default: `"/callback"`. */
	callbackPath?: string;
	/** Optional extra query parameters for the authorization URL (e.g. `{ audience: "..." }`). */
	extraAuthParams?: Record<string, string>;
	/** Whether this OAuth login represents a subscription plan. Default: `false`. */
	isSubscription?: boolean;
	/** Static models exposed by this provider. */
	models: Array<{
		id: string;
		name?: string;
		reasoning?: boolean;
		contextWindow?: number;
		maxTokens?: number;
	}>;
}

const GENERIC_OAUTH_MODEL_SCHEMA = obj({
	id: str({ minLength: 1 }),
	name: opt(str({ minLength: 1 })),
	reasoning: opt(bool()),
	contextWindow: opt(int({ minimum: 1024 })),
	maxTokens: opt(int({ minimum: 64 })),
});

const GENERIC_OAUTH_PROVIDER_SCHEMA = obj({
	id: str({ minLength: 1, maxLength: 64 }),
	name: str({ minLength: 1, maxLength: 120 }),
	baseUrl: str({ minLength: 1 }),
	api: opt(str({ minLength: 1 })),
	authorizationUrl: str({ minLength: 1 }),
	tokenUrl: str({ minLength: 1 }),
	clientId: str({ minLength: 1 }),
	clientSecret: opt(str({ minLength: 1 })),
	scopes: opt(arr(str({ minLength: 1 }))),
	redirectPort: opt(int({ minimum: 0, maximum: 65535 })),
	callbackPath: opt(str({ minLength: 1 })),
	extraAuthParams: opt(map(str())),
	isSubscription: opt(bool()),
	models: arr(GENERIC_OAUTH_MODEL_SCHEMA),
});

const GENERIC_OAUTH_LIST_SCHEMA = arr(GENERIC_OAUTH_PROVIDER_SCHEMA);
const providerListValidator = compile(GENERIC_OAUTH_LIST_SCHEMA);

export interface PkcePair {
	verifier: string;
	challenge: string;
}

/** Generate a RFC 7636 PKCE verifier and S256 challenge. */
export function generatePkcePair(): PkcePair {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	return { verifier, challenge };
}

/** Build an OAuth 2.0 Authorization Code + PKCE URL. */
export function buildAuthorizationUrl(
	config: GenericOAuthProviderConfig,
	params: { redirectUri: string; state: string; codeChallenge: string },
): string {
	const url = new URL(config.authorizationUrl);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", config.clientId);
	url.searchParams.set("redirect_uri", params.redirectUri);
	url.searchParams.set("state", params.state);
	url.searchParams.set("code_challenge", params.codeChallenge);
	url.searchParams.set("code_challenge_method", "S256");
	if (config.scopes && config.scopes.length > 0) {
		url.searchParams.set("scope", config.scopes.join(" "));
	}
	if (config.extraAuthParams) {
		for (const [key, value] of Object.entries(config.extraAuthParams)) {
			url.searchParams.set(key, value);
		}
	}
	return url.toString();
}

interface TokenEndpointResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	error?: string;
	error_description?: string;
}

/** Exchange an authorization code + PKCE verifier at the OAuth token endpoint. */
export async function exchangeAuthorizationCode(
	config: GenericOAuthProviderConfig,
	params: { code: string; redirectUri: string; codeVerifier: string },
	fetchImpl: typeof fetch = fetch,
	signal?: AbortSignal,
): Promise<OAuthCredentials> {
	const body = new URLSearchParams({
		grant_type: "authorization_code",
		client_id: config.clientId,
		code: params.code,
		redirect_uri: params.redirectUri,
		code_verifier: params.codeVerifier,
	});
	if (config.clientSecret) {
		body.set("client_secret", config.clientSecret);
	}

	const response = await fetchImpl(config.tokenUrl, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: body.toString(),
		signal,
	});

	const payload = (await response.json()) as TokenEndpointResponse;
	if (!response.ok || !payload.access_token) {
		const reason = payload.error_description ?? payload.error ?? `HTTP ${response.status}`;
		throw new Error(`OAuth token exchange failed for ${config.name}: ${reason}`);
	}

	const expiresInSec = typeof payload.expires_in === "number" && payload.expires_in > 0 ? payload.expires_in : 3600;
	return {
		access: payload.access_token,
		refresh: payload.refresh_token ?? "",
		expires: Date.now() + expiresInSec * 1000,
	};
}

/** Refresh an expired OAuth access token using the stored refresh token. */
export async function refreshOAuthCredentials(
	config: GenericOAuthProviderConfig,
	credentials: OAuthCredentials,
	fetchImpl: typeof fetch = fetch,
	signal?: AbortSignal,
): Promise<OAuthCredentials> {
	if (!credentials.refresh) {
		throw new Error(`No refresh token available for ${config.name}. Please run /login again.`);
	}
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		client_id: config.clientId,
		refresh_token: credentials.refresh,
	});
	if (config.clientSecret) {
		body.set("client_secret", config.clientSecret);
	}

	const response = await fetchImpl(config.tokenUrl, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: body.toString(),
		signal,
	});

	const payload = (await response.json()) as TokenEndpointResponse;
	if (!response.ok || !payload.access_token) {
		const reason = payload.error_description ?? payload.error ?? `HTTP ${response.status}`;
		throw new Error(`OAuth token refresh failed for ${config.name}: ${reason}`);
	}

	const expiresInSec = typeof payload.expires_in === "number" && payload.expires_in > 0 ? payload.expires_in : 3600;
	return {
		...credentials,
		access: payload.access_token,
		refresh: payload.refresh_token ?? credentials.refresh,
		expires: Date.now() + expiresInSec * 1000,
	};
}

function startLoopbackCallbackServer(
	port: number,
	callbackPath: string,
	expectedState: string,
	signal?: AbortSignal,
): Promise<{ redirectUri: string; waitForCode: Promise<string>; close: () => void }> {
	return new Promise((resolveServer, rejectServer) => {
		let resolveCode!: (code: string) => void;
		let rejectCode!: (err: Error) => void;
		const waitForCode = new Promise<string>((res, rej) => {
			resolveCode = res;
			rejectCode = rej;
		});

		const server = createServer((req, res) => {
			const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
			if (reqUrl.pathname !== callbackPath) {
				res.writeHead(404);
				res.end("Not found");
				return;
			}
			const error = reqUrl.searchParams.get("error");
			const state = reqUrl.searchParams.get("state");
			const code = reqUrl.searchParams.get("code");

			if (error) {
				res.writeHead(400, { "Content-Type": "text/plain" });
				res.end(`Authorization failed: ${error}`);
				rejectCode(new Error(`OAuth authorization failed: ${error}`));
				return;
			}
			if (state !== expectedState) {
				res.writeHead(400, { "Content-Type": "text/plain" });
				res.end("Invalid OAuth state parameter.");
				rejectCode(new Error("OAuth state mismatch"));
				return;
			}
			if (!code) {
				res.writeHead(400, { "Content-Type": "text/plain" });
				res.end("Missing authorization code.");
				rejectCode(new Error("Missing OAuth authorization code"));
				return;
			}
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end("<html><body><h2>Signed in to Lyra</h2><p>You may close this tab.</p></body></html>");
			resolveCode(code);
		});

		const close = () => {
			server.close();
		};

		const onAbort = () => {
			close();
			rejectCode(new Error("OAuth login aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		server.once("error", (err) => {
			signal?.removeEventListener("abort", onAbort);
			rejectServer(err);
		});

		server.listen(port, "127.0.0.1", () => {
			const address = server.address();
			const actualPort = typeof address === "object" && address ? address.port : port;
			resolveServer({
				redirectUri: `http://127.0.0.1:${actualPort}${callbackPath}`,
				waitForCode,
				close: () => {
					signal?.removeEventListener("abort", onAbort);
					server.close();
				},
			});
		});
	});
}

function parseManualCode(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
		try {
			const url = new URL(trimmed);
			const code = url.searchParams.get("code");
			if (code) return code;
		} catch {
			// Fall through to raw code.
		}
	}
	return trimmed;
}

/** Build a Pi `ProviderConfig` with OAuth 2.0 + PKCE login & refresh wired in. */
export function buildGenericOAuthProviderConfig(
	config: GenericOAuthProviderConfig,
	fetchImpl: typeof fetch = fetch,
): ProviderConfig {
	const models: ProviderModelConfig[] = config.models.map((m) => ({
		id: m.id,
		name: m.name ?? m.id,
		reasoning: m.reasoning ?? false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: m.contextWindow ?? 128_000,
		maxTokens: m.maxTokens ?? 16_384,
	}));

	const callbackPath = config.callbackPath ?? "/callback";
	const redirectPort = config.redirectPort ?? 1455;

	return {
		baseUrl: config.baseUrl,
		api: config.api ?? "openai-completions",
		authHeader: true,
		models,
		oauth: {
			name: config.name,
			isSubscription: config.isSubscription ?? false,
			async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
				const { verifier, challenge } = generatePkcePair();
				const state = randomBytes(16).toString("base64url");
				const server = await startLoopbackCallbackServer(redirectPort, callbackPath, state, callbacks.signal);

				try {
					const authUrl = buildAuthorizationUrl(config, {
						redirectUri: server.redirectUri,
						state,
						codeChallenge: challenge,
					});
					callbacks.onAuth({
						url: authUrl,
						instructions: `Sign in to ${config.name} in your browser (or paste the callback URL / code below).`,
					});

					const code = callbacks.onManualCodeInput
						? await Promise.race([
								server.waitForCode,
								callbacks.onManualCodeInput().then((raw) => parseManualCode(raw)),
							])
						: await server.waitForCode;

					callbacks.onProgress?.(`Exchanging authorization code with ${config.name}...`);
					return await exchangeAuthorizationCode(
						config,
						{ code, redirectUri: server.redirectUri, codeVerifier: verifier },
						fetchImpl,
						callbacks.signal,
					);
				} finally {
					server.close();
				}
			},
			async refreshToken(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials> {
				return refreshOAuthCredentials(config, credentials, fetchImpl, signal);
			},
			getApiKey(credentials: OAuthCredentials): string {
				return credentials.access;
			},
		},
	};
}

/**
 * Load declarative OAuth provider definitions from `<agentDir>/oauth-providers.json`.
 * Returns an empty array if the file does not exist or is invalid.
 */
export function loadOAuthProvidersFile(agentDir = getAgentDir()): {
	providers: GenericOAuthProviderConfig[];
	errors: string[];
} {
	const filePath = join(agentDir, "oauth-providers.json");
	if (!existsSync(filePath)) {
		return { providers: [], errors: [] };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf-8"));
	} catch (error) {
		return {
			providers: [],
			errors: [`Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`],
		};
	}

	const schemaErrors = providerListValidator.errors(parsed);
	if (schemaErrors.length > 0) {
		return {
			providers: [],
			errors: schemaErrors.map((err) => `${filePath}${err.path || ""}: ${err.message}`),
		};
	}

	return { providers: parsed as GenericOAuthProviderConfig[], errors: [] };
}

/** Register one or more generic OAuth 2.0 + PKCE providers onto a Pi `ExtensionAPI`. */
export function registerGenericOAuthProviders(
	pi: ExtensionAPI,
	providers: readonly GenericOAuthProviderConfig[],
): void {
	for (const provider of providers) {
		pi.registerProvider(provider.id, buildGenericOAuthProviderConfig(provider));
	}
}

/** Standalone Pi extension factory for registering custom OAuth 2.0 + PKCE providers. */
export function createGenericOAuthProviderExtension(
	providers: readonly GenericOAuthProviderConfig[],
): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		registerGenericOAuthProviders(pi, providers);
	};
}
