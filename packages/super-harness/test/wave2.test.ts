import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckpointManager } from "../src/checkpoint.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { SubHarnessRunner } from "../src/runner.ts";
import { detectProjectVerification, formatDetectedVerifyForPrompt } from "../src/verify-detect.ts";

describe("detectProjectVerification", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "lyra-verify-detect-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("detects Node scripts with package manager and skips placeholder test scripts", () => {
		writeFileSync(join(dir, "pnpm-lock.yaml"), "", "utf-8");
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				scripts: {
					check: "biome check .",
					typecheck: "tsc --noEmit",
					test: 'echo "Error: no test specified" && exit 1',
					build: "tsc",
				},
			}),
			"utf-8",
		);

		const cmds = detectProjectVerification(dir);
		expect(cmds.map((c) => `${c.kind}:${c.command}`)).toEqual([
			"check:pnpm check",
			"typecheck:pnpm typecheck",
			"build:pnpm build",
		]);
		expect(formatDetectedVerifyForPrompt(cmds)).toContain("pnpm check");
	});

	it("detects Cargo, Go, and Python verification commands", () => {
		writeFileSync(join(dir, "Cargo.toml"), "[package]\nname = 'demo'\n", "utf-8");
		writeFileSync(join(dir, "go.mod"), "module example.com/demo\n", "utf-8");
		writeFileSync(join(dir, "pyproject.toml"), "[tool.ruff]\n[tool.pytest.ini_options]\n", "utf-8");

		const cmds = detectProjectVerification(dir);
		const list = cmds.map((c) => c.command);
		expect(list).toContain("cargo check");
		expect(list).toContain("cargo test");
		expect(list).toContain("go vet ./...");
		expect(list).toContain("go test ./...");
		expect(list).toContain("ruff check .");
		expect(list).toContain("pytest");
	});
});

describe("CheckpointManager", () => {
	let repoDir: string;

	beforeEach(() => {
		repoDir = mkdtempSync(join(tmpdir(), "lyra-checkpoint-test-"));
		spawnSync("git", ["init"], { cwd: repoDir });
		spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
		spawnSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
		writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n", "utf-8");
		spawnSync("git", ["add", "app.ts"], { cwd: repoDir });
		spawnSync("git", ["commit", "-m", "initial"], { cwd: repoDir });
	});

	afterEach(() => {
		rmSync(repoDir, { recursive: true, force: true });
	});

	it("snapshots dirty tracked files, restores on undoLatest, and removes only newly created untracked files", () => {
		// Pre-existing dirty edit + pre-existing untracked file before checkpoint
		writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n", "utf-8");
		writeFileSync(join(repoDir, "keep-me.txt"), "user scratch\n", "utf-8");

		const manager = new CheckpointManager();
		const cp = manager.create(repoDir, "coding");
		expect(cp).toBeDefined();
		expect(manager.size()).toBe(1);

		// Simulate agent modifying tracked file and adding a new untracked file
		writeFileSync(join(repoDir, "app.ts"), "export const v = 999;\n", "utf-8");
		writeFileSync(join(repoDir, "agent-temp.ts"), "export const bad = true;\n", "utf-8");

		const restored = manager.undoLatest(repoDir);
		expect(restored.kind).toBe("restored");
		if (restored.kind === "restored") {
			expect(restored.removedUntracked).toEqual(["agent-temp.ts"]);
		}
		expect(readFileSync(join(repoDir, "app.ts"), "utf-8")).toBe("export const v = 2;\n");
		expect(existsSync(join(repoDir, "keep-me.txt"))).toBe(true);
		expect(existsSync(join(repoDir, "agent-temp.ts"))).toBe(false);
		expect(manager.undoLatest(repoDir).kind).toBe("empty");
	});
});

describe("SubHarnessRunner resumable sessionKey", () => {
	let tempRoot: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "lyra-resume-test-"));
		cwd = join(tempRoot, "project");
		agentDir = join(tempRoot, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("reuses the warm sub-harness session across calls with the same sessionKey", async () => {
		const faux = fauxProvider({ provider: "faux-resume" });
		let secondCallMessageCount = 0;
		faux.setResponses([
			fauxAssistantMessage("Remembered secret token ALPHA."),
			(context) => {
				secondCallMessageCount = context.messages.length;
				return fauxAssistantMessage("Still remember ALPHA.");
			},
		]);

		const runtime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const m = faux.getModel();
		runtime.registerProvider(m.provider, {
			baseUrl: m.baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			streamSimple: (model, context, options) => faux.provider.streamSimple(model, context, options),
			models: faux.models.map((item) => ({
				id: item.id,
				name: item.name,
				reasoning: item.reasoning,
				input: item.input,
				cost: item.cost,
				contextWindow: item.contextWindow,
				maxTokens: item.maxTokens,
			})),
		});

		const registry = new HarnessRegistry({ cwd, agentDir });
		const runner = new SubHarnessRunner(registry);
		try {
			await runner.execute(
				{ kind: "single", task: { harnessId: "general", task: "Remember ALPHA", sessionKey: "fix-loop" } },
				{ cwd, agentDir, modelRuntime: runtime, defaultModel: m, settingsManager: SettingsManager.inMemory() },
			);
			const second = await runner.execute(
				{ kind: "single", task: { harnessId: "general", task: "What did I ask?", sessionKey: "fix-loop" } },
				{ cwd, agentDir, modelRuntime: runtime, defaultModel: m, settingsManager: SettingsManager.inMemory() },
			);

			expect(second.results[0].kind).toBe("completed");
			// System + user1 + assistant1 + user2 => >= 4 messages (proves session history was preserved!)
			expect(secondCallMessageCount).toBeGreaterThanOrEqual(4);
		} finally {
			runner.disposeSessions();
		}
	});
});
