/** Deterministic outbound secret redaction shield for tool outputs before they leave to an LLM provider. */

export interface SecretRedactionResult {
	text: string;
	redacted: boolean;
	kinds: string[];
}

interface SecretRule {
	kind: string;
	regex: RegExp;
	replace: (match: string, ...groups: string[]) => string;
}

const PLACEHOLDER_VALUE_RE =
	/^(?:your[-_]|example|placeholder|dummy|fake|test[-_]|changeme|replace[-_]|xxxx+|sk-xxx|\$\{|<[^>]+>)/i;

const SECRET_RULES: readonly SecretRule[] = [
	{
		kind: "private-key",
		regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
		replace: () => "[REDACTED_SECRET:private-key]",
	},
	{
		kind: "anthropic-key",
		regex: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{20,}\b/g,
		replace: () => "[REDACTED_SECRET:anthropic-key]",
	},
	{
		kind: "openai-key",
		regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}\b/g,
		replace: () => "[REDACTED_SECRET:openai-key]",
	},
	{
		kind: "github-token",
		regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b|\bgithub_pat_[A-Za-z0-9_]{24,}\b/g,
		replace: () => "[REDACTED_SECRET:github-token]",
	},
	{
		kind: "aws-access-key",
		regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
		replace: () => "[REDACTED_SECRET:aws-access-key]",
	},
	{
		kind: "google-api-key",
		regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
		replace: () => "[REDACTED_SECRET:google-api-key]",
	},
	{
		kind: "slack-token",
		regex: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
		replace: () => "[REDACTED_SECRET:slack-token]",
	},
	{
		kind: "stripe-key",
		regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/g,
		replace: () => "[REDACTED_SECRET:stripe-key]",
	},
	{
		kind: "rayucode-key",
		regex: /\brayu_sk_live_[0-9A-Za-z_-]{16,}\b/g,
		replace: () => "[REDACTED_SECRET:rayucode-key]",
	},
	{
		kind: "bearer-jwt",
		regex: /\b(Bearer\s+)(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
		replace: (_match, prefix) => `${prefix}[REDACTED_SECRET:bearer-jwt]`,
	},
	{
		kind: "db-url-credential",
		regex: /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss):\/\/[^:\s/@]+:)([^@\s/]{8,})(@)/gi,
		replace: (_match, prefix, secret, at) =>
			PLACEHOLDER_VALUE_RE.test(secret) ? _match : `${prefix}[REDACTED_SECRET:db-password]${at}`,
	},
	{
		kind: "env-secret",
		regex: /(^|[\s,{])(["']?(?:[A-Z0-9_]*?(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|AUTH_TOKEN|CLIENT_SECRET|DB_PASSWORD|DATABASE_PASSWORD))["']?\s*[:=]\s*["']?)([A-Za-z0-9_./+=-]{16,})(["']?)/gm,
		replace: (match, lead, keyPart, value, quote) =>
			PLACEHOLDER_VALUE_RE.test(value) || value.startsWith("[REDACTED_SECRET:")
				? match
				: `${lead}${keyPart}[REDACTED_SECRET:env-secret]${quote}`,
	},
];

/**
 * Scan tool output for credentials, tokens, private keys, and `.env` secrets and redact them in place.
 * Preserves surrounding structure and variable names so the model can still debug safely.
 */
export function redactSecrets(input: string): SecretRedactionResult {
	if (!input) {
		return { text: input, redacted: false, kinds: [] };
	}

	let text = input;
	const kinds: string[] = [];

	for (const rule of SECRET_RULES) {
		let matched = false;
		text = text.replace(rule.regex, (...args) => {
			const match = args[0] as string;
			const groups = args.slice(1, -2) as string[];
			const replaced = rule.replace(match, ...groups);
			if (replaced !== match) {
				matched = true;
			}
			return replaced;
		});
		if (matched) {
			kinds.push(rule.kind);
		}
	}

	return { text, redacted: kinds.length > 0, kinds };
}
