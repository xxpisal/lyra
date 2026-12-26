import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatFeatureMapForPrompt, loadFeatureMap } from "../src/feature-map.ts";
import { evaluateQualityGate } from "../src/guardrails.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { runSubHarness } from "../src/runner.ts";
import type { SubHarnessEvent } from "../src/types.ts";

async function createTestModelRuntime(faux: ReturnType<typeof fauxProvider>, agentDir: string): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const defaultModel = faux.getModel();
	runtime.registerProvider(defaultModel.provider, {
		baseUrl: defaultModel.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		streamSimple: (model, context, options) => faux.provider.streamSimple(model, context, options),
		models: faux.models.map((m) => ({
			id: m.id,
			name: m.name,
			reasoning: m.reasoning,
			input: m.input,
			cost: m.cost,
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
		})),
	});
	return runtime;
}

describe("anti-slop quality gates and feature map", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "lyra-quality-test-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("blocks unsolicited markdown files while allowing README.md and AGENTS.md", () => {
		const gate = { blockUnsolicitedMarkdown: true };
		expect(evaluateQualityGate(gate, "write", { path: "docs/SUMMARY_OF_CHANGES.md", content: "# Notes" })).toContain(
			"blockUnsolicitedMarkdown",
		);
		expect(evaluateQualityGate(gate, "write", { path: "README.md", content: "# App" })).toBeUndefined();
		expect(evaluateQualityGate(gate, "write", { path: "AGENTS.md", content: "# Rules" })).toBeUndefined();
	});

	it("blocks zero-delay timer workarounds with a root-cause diagnostic", () => {
		const gate = { blockZeroDelayTimers: true };
		expect(
			evaluateQualityGate(gate, "edit", {
				path: "src/ui.ts",
				newText: "setTimeout(() => release(id), 0);",
			}),
		).toContain("blockZeroDelayTimers");
		expect(
			evaluateQualityGate(gate, "write", {
				path: "src/ui.ts",
				content: "requestAnimationFrame(() => render());",
			}),
		).toContain("blockZeroDelayTimers");
		expect(
			evaluateQualityGate(gate, "write", {
				path: "src/ui.ts",
				content: "setTimeout(() => retry(), 5000);",
			}),
		).toBeUndefined();
	});

	it("enforces directory-boundary forbiddenImports rules", () => {
		const gate = {
			forbiddenImports: [
				{
					fromPathPattern: "^electron-renderer/",
					importPattern: "electron-main/",
					message: "Renderer code must not import from electron-main; move shared types to shared/.",
				},
			],
		};
		expect(
			evaluateQualityGate(gate, "write", {
				path: "electron-renderer/chat.ts",
				content: 'import { db } from "../electron-main/db.ts";',
			}),
		).toContain("move shared types to shared/");
		expect(
			evaluateQualityGate(gate, "write", {
				path: "electron-renderer/chat.ts",
				content: 'import type { Msg } from "../shared/types.ts";',
			}),
		).toBeUndefined();
	});

	it("blocks unsolicited markdown inside a live coding sub-harness session", async () => {
		const faux = fauxProvider({ provider: "faux-quality-live" });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "RANDOM_PLAN.md", content: "# Slop" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Skipped unsolicited markdown file."),
		]);
		const modelRuntime = await createTestModelRuntime(faux, agentDir);
		const registry = new HarnessRegistry({ cwd, agentDir });
		const coding = registry.get("coding");
		expect(coding).toBeDefined();
		if (!coding) return;

		const events: SubHarnessEvent[] = [];
		const result = await runSubHarness(coding, "Write a summary markdown file", {
			cwd,
			agentDir,
			modelRuntime,
			defaultModel: faux.getModel(),
			settingsManager: SettingsManager.inMemory(),
			onEvent: (e) => events.push(e),
		});

		expect(existsSync(join(cwd, "RANDOM_PLAN.md"))).toBe(false);
		expect(events.some((e) => e.kind === "tool_blocked" && e.reason.includes("blockUnsolicitedMarkdown"))).toBe(true);
		expect(result.kind).toBe("completed");
	});

	it("loads, validates, and formats .pi/feature-map.json", () => {
		expect(loadFeatureMap(cwd).features).toEqual([]);

		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "feature-map.json"),
			JSON.stringify([
				{
					id: "settings-dialog",
					name: "Settings Dialog",
					userPath: "Click gear icon in left sidebar -> Settings",
					entryFiles: ["src/ui/settings.tsx"],
					verifyCommand: "npm test -- settings",
					proofCriteria: "Settings panel opens and theme toggle persists after reload",
				},
			]),
			"utf-8",
		);

		const loaded = loadFeatureMap(cwd);
		expect(loaded.errors).toEqual([]);
		expect(loaded.features).toHaveLength(1);
		const formatted = formatFeatureMapForPrompt(loaded.features);
		expect(formatted).toContain("`settings-dialog`");
		expect(formatted).toContain("npm test -- settings");
		expect(formatted).toContain("theme toggle persists");
	});
});
