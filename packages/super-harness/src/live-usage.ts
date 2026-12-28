// Fixed destinations only. Never render remote text, headers or exception messages.
import type { Credential } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { formatWindow } from "./codex-usage.ts";

const unavailable = "unavailable";
// The raw auth.json slot has not been resolved or schema checked by Pi.
const literal = Type.String({ pattern: "^[A-Za-z0-9._~-]+$" });

export async function liveUsage(id: string, credential: Credential): Promise<string> {
	if (credential.env !== undefined) return "No live quota: custom credential environment.";
	if (credential.type === "oauth" && (!Number.isFinite(credential.expires) || credential.expires <= Date.now()))
		return "No live quota: reauthenticate in /accounts.";
	const token = credential.type === "oauth" ? credential.access : credential.key;
	if (!Check(literal, token)) return "No live quota: requires a direct credential.";
	const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
	let url: string;
	let format: (body: unknown) => string;
	switch (id) {
		case "openrouter":
			if (
				!token.startsWith("sk-or-") ||
				(credential.type === "oauth" &&
					(credential.refresh !== "" || credential.expires !== Number.MAX_SAFE_INTEGER))
			)
				return "No live quota: requires an OpenRouter key.";
			url = "https://openrouter.ai/api/v1/key";
			format = openRouter;
			break;
		case "deepseek":
			if (credential.type !== "api_key" || !/^sk-[a-zA-Z0-9]+$/.test(token))
				return "No live quota: requires a DeepSeek API key.";
			url = "https://api.deepseek.com/user/balance";
			format = deepSeek;
			break;
		case "anthropic":
			if (credential.type !== "oauth" || !credential.refresh || !token.startsWith("sk-ant-oat"))
				return "No live quota: requires Claude subscription OAuth, not an API key.";
			url = "https://api.anthropic.com/api/oauth/usage";
			headers["anthropic-beta"] = "oauth-2025-04-20";
			format = anthropic;
			break;
		default:
			return unavailable;
	}
	const signal = AbortSignal.timeout(10000);
	try {
		const response = await fetch(url, { method: "GET", headers, redirect: "error", signal });
		if (!response.ok) {
			await response.body?.cancel();
			return `unavailable (HTTP ${response.status})`;
		}
		return format(await response.json());
	} catch {
		return signal.aborted ? "unavailable (timed out)" : unavailable;
	}
}

const field = Type.Optional(Type.Unknown());
const keySchema = Type.Object({ data: Type.Object({ usage: field, limit: field, limit_remaining: field }) });

function dollars(value: unknown): string {
	return typeof value === "number" && Number.isFinite(value) ? `$${value}` : unavailable;
}

function openRouter(body: unknown): string {
	if (!Check(keySchema, body)) return unavailable;
	const { usage, limit, limit_remaining } = body.data;
	return `Key spend ${dollars(usage)} · limit ${limit === null ? "not set" : dollars(limit)} · limit remaining ${dollars(limit_remaining)}`;
}

const balances = Type.Object({ balance_infos: Type.Array(Type.Unknown()) });
const balance = Type.Object({
	currency: Type.Union([Type.Literal("USD"), Type.Literal("CNY")]),
	total_balance: field,
	granted_balance: field,
	topped_up_balance: field,
});

function amount(value: unknown): string {
	if (typeof value === "string" && /^-?\d{1,20}(?:\.\d{1,18})?$/.test(value)) return value;
	return typeof value === "number" && Number.isFinite(value) ? String(value) : unavailable;
}

function deepSeek(body: unknown): string {
	if (!Check(balances, body)) return unavailable;
	const lines = [];
	for (const row of body.balance_infos) {
		if (!Check(balance, row)) continue;
		lines.push(
			`Balance ${row.currency} ${amount(row.total_balance)} · granted ${amount(row.granted_balance)} · topped up ${amount(row.topped_up_balance)}`,
		);
	}
	return lines.join("\n") || unavailable;
}

const windows = Type.Object({ five_hour: field, seven_day: field });
const windowSchema = Type.Object({ utilization: field, resets_at: field });

function anthropic(body: unknown): string {
	if (!Check(windows, body)) return unavailable;
	const now = Date.now();
	function render(value: unknown) {
		if (!Check(windowSchema, value)) return unavailable;
		const reset = typeof value.resets_at === "string" ? Date.parse(value.resets_at) / 1000 : undefined;
		return formatWindow({ used_percent: value.utilization, reset_at: reset }, now);
	}
	return `Remaining · Resets in Phnom Penh (UTC+7)\n  5h      ${render(body.five_hour)}\n  Weekly  ${render(body.seven_day)}`;
}
