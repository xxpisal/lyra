import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { createSuperHarnessExtension } from "../src/extension.ts";

it.each(["active", "shutdown", "disposed"])("reapplies the startup title only to a live TUI: %s", async (state) => {
	const cwd = mkdtempSync(join(tmpdir(), "lyra-title-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	vi.stubEnv("LYRA_NO_UPDATE_CHECK", "1");
	onTestFinished(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});
	const agentDir = join(cwd, "agent");
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		extensionFactories: [createSuperHarnessExtension({ cwd, agentDir })],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		modelRuntime: await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		}),
		sessionManager: SessionManager.inMemory(cwd),
	});
	const setTitle = vi.fn();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		await session.bindExtensions({ mode: "tui", uiContext: { ...session.extensionRunner.getUIContext(), setTitle } });
		expect(setTitle).toHaveBeenCalledTimes(1);
		if (state === "shutdown") await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		if (state !== "disposed") vi.advanceTimersByTime(150);
	} finally {
		session.dispose();
	}
	if (state === "disposed") vi.advanceTimersByTime(150);
	expect(setTitle).toHaveBeenCalledTimes(state === "active" ? 2 : 1);
});
