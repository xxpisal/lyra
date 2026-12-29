import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ProviderHealthTracker } from "../src/failover.ts";
import { RESEARCH_SUB_HARNESS } from "../src/presets.ts";
import { runSubHarness } from "../src/runner.ts";
import type { TokenBudgetSpec } from "../src/types.ts";

async function setup(parent: TokenBudgetSpec = {}, beforeFirstResponse?: () => Promise<void>) {
	const cwd = mkdtempSync(join(tmpdir(), "budget-admission-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "notes.txt"), "evidence");
	const modelRuntime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const faux = fauxProvider({
		provider: "budget-admission",
		models: [{ id: "main", maxTokens: 16_384 }, { id: "backup" }],
	});
	const defaultModel = faux.getModel();
	const responses = [fauxAssistantMessage("done")];
	const models: string[] = [];
	const remaining = () => parent;
	const fallbacks: string[] = [];
	modelRuntime.registerProvider(defaultModel.provider, {
		api: faux.api,
		baseUrl: defaultModel.baseUrl,
		apiKey: "fake",
		models: faux.models,
		streamSimple(model) {
			const stream = createAssistantMessageEventStream();
			const message = responses[models.length];
			models.push(model.id);
			message.usage = {
				...message.usage,
				input: 10,
				totalTokens: 10,
				cost: { ...message.usage.cost, input: 0.25, total: 0.25 },
			};
			const finish = () => {
				if (message.stopReason === "error") stream.push({ type: "error", reason: "error", error: message });
				else stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
			};
			if (beforeFirstResponse && models.length === 1) void beforeFirstResponse().then(finish);
			else finish();
			return stream;
		},
	});
	return {
		models,
		fallbacks,
		responses,
		run(tokenBudget: TokenBudgetSpec = {}) {
			return runSubHarness({ ...RESEARCH_SUB_HARNESS, tier: undefined, tokenBudget }, "Inspect notes", {
				cwd,
				agentDir: cwd,
				modelRuntime,
				defaultModel,
				routing: {
					policy: { enabled: fallbacks.length > 0, allowPaid: true, allowCrossProvider: false, models: fallbacks },
					health: new ProviderHealthTracker(),
					remaining,
					notify: () => {},
				},
			});
		},
	};
}

describe("native request admission", () => {
	it.each([
		{ local: { maxTotalTokens: 0 }, parent: {}, reason: "Token" },
		{ local: {}, parent: { maxCostUsd: -1 }, reason: "Cost" },
	])("rejects an exhausted $reason budget before contacting the provider", async ({ local, parent, reason }) => {
		const fixture = await setup(parent);
		expect(await fixture.run(local)).toMatchObject({
			kind: "failed",
			turns: 0,
			error: expect.stringContaining(`${reason} budget exhausted`),
		});
		expect(fixture.models).toHaveLength(0);
	});

	it.each([
		{ local: { maxTotalTokens: 10 }, parent: {}, reason: "Token" },
		{ local: {}, parent: { maxCostUsd: 0.25 }, reason: "Cost" },
	])("blocks a tool continuation at the exact $reason cap", async ({ local, parent, reason }) => {
		const fixture = await setup(parent);
		fixture.responses.unshift(
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
		);
		expect(await fixture.run(local)).toMatchObject({
			kind: "failed",
			turns: 1,
			usage: { totalTokens: 10, cost: 0.25, readCalls: 1 },
			error: expect.stringContaining(`${reason} budget exhausted`),
		});
		expect(fixture.models).toHaveLength(1);
	});

	it("holds the entire shared parent cap while the first worker is streaming", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		// The output limit alone fits, but adding the prompt exceeds the parent cap.
		const fixture = await setup({ maxTotalTokens: 16_385 }, () => {
			started.resolve();
			return release.promise;
		});
		fixture.responses.push(fauxAssistantMessage("unexpected second stream"));
		const first = fixture.run();
		try {
			await Promise.race([started.promise, first]);
			expect(fixture.models).toEqual(["main"]);
			expect(await fixture.run()).toMatchObject({
				kind: "failed",
				turns: 0,
				error: expect.stringContaining("Token budget exhausted"),
			});
			expect(fixture.models).toEqual(["main"]);
		} finally {
			release.resolve();
			await first;
		}
		expect(await first).toMatchObject({ kind: "completed", usage: { totalTokens: 10 } });
	});

	it("replaces the primary reservation for fallback and charges both attempts before continuing", async () => {
		vi.stubEnv("LYRA_DISABLE_FAST_FALLBACK", undefined);
		vi.stubEnv("LYRA_MODEL_FAST", undefined);
		const fixture = await setup({ maxTotalTokens: 25_000 });
		fixture.fallbacks.push("budget-admission/backup");
		fixture.responses.unshift(
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503" }),
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
		);
		expect(await fixture.run()).toMatchObject({
			kind: "completed",
			turns: 2,
			usage: { totalTokens: 30, cost: 0.75, readCalls: 1 },
		});
		expect(fixture.models).toEqual(["main", "backup", "main"]);
	});

	it("accepts a finished answer exactly at both caps", async () => {
		const fixture = await setup();
		expect(await fixture.run({ maxTotalTokens: 10, maxCostUsd: 0.25 })).toMatchObject({
			kind: "completed",
			output: "done",
			turns: 1,
		});
		expect(fixture.models).toHaveLength(1);
	});
});
