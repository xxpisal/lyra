import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	classifyProviderError,
	formatProviderHealthSummary,
	ProviderHealthTracker,
	resolveFailoverModel,
} from "../src/failover.ts";
import { renderLyraFooterLine } from "../src/header.ts";
import { GENERAL_SUB_HARNESS } from "../src/presets.ts";
import { runSubHarness } from "../src/runner.ts";
import { redactSecrets } from "../src/secrets.ts";

describe("redactSecrets", () => {
	it("redacts API keys, private keys, JWTs, DB credentials, and .env secrets", () => {
		const sample = [
			"ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
			"OPENAI_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
			"GH=ghp_1234567890abcdefghijklmnopqrstuvwxyz",
			"AWS=AKIAIOSFODNN7EXAMPLE",
			"RAYU=rayu_sk_live_1234567890abcdef1234",
			"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890",
			"DATABASE_URL=postgres://admin:supersecretpassword@db.internal:5432/app",
			"CUSTOM_SECRET_KEY=real_prod_value_9876543210abcdef",
			"-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----",
		].join("\n");

		const res = redactSecrets(sample);
		expect(res.redacted).toBe(true);
		expect(res.text).not.toContain("sk-ant-api03");
		expect(res.text).not.toContain("sk-proj-");
		expect(res.text).not.toContain("ghp_1234567890");
		expect(res.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
		expect(res.text).not.toContain("rayu_sk_live_1234567890");
		expect(res.text).not.toContain("eyJhbGciOiJIUzI1NiJ9");
		expect(res.text).not.toContain("supersecretpassword");
		expect(res.text).not.toContain("real_prod_value_9876543210abcdef");
		expect(res.text).not.toContain("abc123");
		expect(res.text).toContain("[REDACTED_SECRET:private-key]");
		expect(res.text).toContain("[REDACTED_SECRET:anthropic-key]");
		expect(res.text).toContain("[REDACTED_SECRET:db-password]");
		expect(res.text).toContain("DATABASE_URL=postgres://admin:[REDACTED_SECRET:db-password]@db.internal:5432/app");
	});

	it("does not redact obvious placeholder values or plain code", () => {
		const sample = "API_KEY=your-api-key-here\nconst greeting = 'hello world';";
		const res = redactSecrets(sample);
		expect(res.redacted).toBe(false);
		expect(res.text).toBe(sample);
	});
});

describe("ProviderHealthTracker & failover", () => {
	it("classifies rate-limit cooldowns and quota exhaustion and expires cooldowns", () => {
		expect(classifyProviderError("HTTP 429 rate_limit_exceeded retry after 30s").kind).toBe("cooldown");
		expect(classifyProviderError("insufficient_quota: credit balance is too low").kind).toBe("exhausted");
		expect(classifyProviderError("syntax error").kind).toBe("none");

		const health = new ProviderHealthTracker();
		const t0 = 1_000_000;
		health.recordResponse("anthropic", 429, { "retry-after": "30" }, t0);
		expect(health.isAvailable("anthropic", t0 + 10_000)).toBe(false);
		expect(health.getState("anthropic", t0 + 10_000).kind).toBe("cooldown");
		expect(health.isAvailable("anthropic", t0 + 31_000)).toBe(true);
		expect(health.getState("anthropic", t0 + 31_000).kind).toBe("healthy");
	});

	it("never infers consent from the authenticated catalog or a configured order", () => {
		const fauxA = fauxProvider({
			provider: "prov-a",
			models: [{ id: "model-pro", cost: { input: 10, output: 30, cacheRead: 1, cacheWrite: 2 } }],
		});
		const fauxB = fauxProvider({
			provider: "prov-b",
			models: [
				{ id: "model-b-pro", cost: { input: 8, output: 24, cacheRead: 1, cacheWrite: 2 } },
				{ id: "model-b-mini", cost: { input: 1, output: 3, cacheRead: 0.1, cacheWrite: 0.2 } },
			],
		});
		const available = [...fauxA.models, ...fauxB.models];
		const health = new ProviderHealthTracker();
		health.recordError("prov-a", "429 rate limit exceeded");

		const request = { failedModel: fauxA.getModel(), availableModels: available, health };
		const order = { ...request, configuredFallbacks: ["prov-b/model-b-mini", "prov-b/model-b-pro"] };
		expect(
			resolveFailoverModel({ ...request, enabled: true, allowPaid: true, allowCrossProvider: true }),
		).toBeUndefined();
		expect(resolveFailoverModel(order)).toBeUndefined();
		expect(resolveFailoverModel({ ...order, enabled: true, allowPaid: true })).toBeUndefined();
		expect(resolveFailoverModel({ ...order, enabled: true, allowCrossProvider: true })).toBeUndefined();
		const approved = { ...order, enabled: true, allowCrossProvider: true, allowPaid: true };
		expect(resolveFailoverModel(approved)?.id).toBe("model-b-mini");
		health.recordError("prov-b", "503", Date.now(), undefined, undefined, "model-b-mini");
		expect(resolveFailoverModel(approved)?.id).toBe("model-b-pro");
		health.markHealthy("prov-b");

		const summary = formatProviderHealthSummary(available, health, fauxA.getModel(), []);
		expect(summary).toContain("prov-a (active): cooldown");
		expect(summary).toContain("prov-b: ok");
	});

	it("renders the compact footer with F1:SHORTCUTS and underlined model even when usingFallback is true", () => {
		const fakeTheme = {
			getColorMode: () => "truecolor" as const,
			fg: (_token: string, text: string) => text,
			bold: (text: string) => text,
		} as unknown as Parameters<typeof renderLyraFooterLine>[0];
		const raw = renderLyraFooterLine(fakeTheme, 120, {
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: 0 },
			cwd: "/tmp/demo-repo",
			gitBranch: "main",
			modelId: "gpt-5.4",
			usingFallback: true,
		});
		expect(raw).toContain("\x1b[4mGPT-5.4\x1b[24m");
		const line = raw.replace(/\x1b\[[0-9;]*m/g, "");
		expect(line).toContain("F1:SHORTCUTS");
		expect(line).toContain("GPT-5.4");
		expect(line).not.toContain("FALLBACK");
	});
});

describe("runSubHarness automatic provider failover", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "pi-super-harness-failover-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("uses only an approved replacement when primary returns 429 rate limit", async () => {
		const primary = fauxProvider({
			provider: "primary-prov",
			models: [{ id: "primary-mini", cost: { input: 1, output: 3, cacheRead: 0.1, cacheWrite: 0.2 } }],
		});
		primary.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate_limit_exceeded" }),
		]);

		const backup = fauxProvider({
			provider: "backup-prov",
			models: [{ id: "backup-mini", cost: { input: 1, output: 3, cacheRead: 0.1, cacheWrite: 0.2 } }],
		});
		backup.setResponses([fauxAssistantMessage("Recovered via backup provider.")]);

		const runtime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		for (const p of [primary, backup]) {
			const m = p.getModel();
			runtime.registerProvider(m.provider, {
				baseUrl: m.baseUrl,
				apiKey: "faux-key",
				api: p.api,
				streamSimple: (model, context, options) => p.provider.streamSimple(model, context, options),
				models: p.models.map((item) => ({
					id: item.id,
					name: item.name,
					reasoning: item.reasoning,
					input: item.input,
					cost: item.cost,
					contextWindow: item.contextWindow,
					maxTokens: item.maxTokens,
				})),
			});
		}

		const health = new ProviderHealthTracker();
		const res = await runSubHarness(GENERAL_SUB_HARNESS, "Answer briefly", {
			cwd,
			agentDir,
			modelRuntime: runtime,
			defaultModel: primary.getModel(),
			providerHealth: health,
			fallbackPolicy: {
				enabled: true,
				allowPaid: true,
				allowCrossProvider: true,
				models: ["backup-prov/backup-mini"],
			},
			settingsManager: SettingsManager.inMemory(),
		});

		expect(res.kind).toBe("completed");
		if (res.kind === "completed") {
			expect(res.output).toContain("Recovered via backup provider.");
			expect(res.model).toBe("backup-prov/backup-mini");
		}
		expect(health.isAvailable("primary-prov")).toBe(false);
		expect(health.isAvailable("backup-prov")).toBe(true);
	});
});
