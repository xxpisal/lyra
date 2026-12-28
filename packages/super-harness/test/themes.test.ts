import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished } from "vitest";
import { renderLyraHeaderLines, renderLyraIdleLogoLines } from "../src/header.ts";
import { InvocationDisplay } from "../src/invocation-display.ts";
import { motionFrame } from "../src/motion.ts";
import { createEmptyUsage } from "../src/runner.ts";

it("discovers all bundled Lyra themes and uses their foregrounds for motion, headers and invocations", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-super-harness-themes-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: SettingsManager.inMemory(),
		additionalThemePaths: [fileURLToPath(new URL("../src/themes/", import.meta.url))],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noContextFiles: true,
	});
	await loader.reload();
	const { themes, diagnostics } = loader.getThemes();
	expect(diagnostics).toEqual([]);
	expect(themes.map((theme) => theme.name).sort()).toEqual([
		"lyra-catppuccin-mocha",
		"lyra-github-dark",
		"lyra-min-dark",
		"lyra-monokai",
		"lyra-tokyo-night",
	]);

	const display = new InvocationDisplay();
	display.workerStarted("reviewer");
	const header = { cwd: "project", harnessCount: 1, usage: createEmptyUsage(), monthReadout: "" };
	for (const theme of themes) {
		expect(motionFrame(theme, "Read", 0, false)).toEqual({
			label: theme.fg("toolTitle", "READ"),
			glyph: theme.fg("toolTitle", "▏···"),
		});
		expect(renderLyraIdleLogoLines(theme, 4, "")[0]).toContain(theme.fg("accent", "LYRA"));
		expect(renderLyraHeaderLines(theme, 80, header)[0]).toContain(theme.fg("muted", "  project"));
		const row = display.render(theme, false, false);
		expect(row).toContain(theme.fg("accent", "REVIEWER"));
		expect(row).toContain(theme.fg("warning", "RUNNING"));
	}
});
