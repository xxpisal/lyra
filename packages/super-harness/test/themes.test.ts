import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, getMarkdownTheme, SettingsManager } from "@earendil-works/pi-coding-agent";
import { parseColor } from "@earendil-works/pi-tui";
import { expect, it, onTestFinished, vi } from "vitest";
import { renderLyraHeaderLines, renderLyraIdleLogoLines } from "../src/header.ts";
import { InvocationDisplay } from "../src/invocation-display.ts";
import { minimalMint } from "../src/minimal-mint.ts";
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
	expect(themes.map((theme) => theme.name).sort()).toEqual(["lyra-prism-twilight"]);

	vi.stubEnv("NO_COLOR", undefined);
	const base = { ...getMarkdownTheme(), heading: (text: string) => text };
	const active = themes[0];
	const reply = minimalMint(base, active);
	expect(reply.heading("Title")).toBe(active.style("Title", { fg: parseColor("#67D4C0") }));
	expect(reply.prose?.("Body")).toBe(active.style("Body", { fg: parseColor("#E2E8F0") }));
	expect(reply.proseLine?.("✓ Done")).toBe(active.style("✓", { fg: parseColor("#6BCB95") }) + reply.prose?.(" Done"));
	expect(reply.proseLine?.("High: bug")).toContain(active.style("High:", { fg: parseColor("#E87979") }));
	expect(reply.highlightCode).toBe(base.highlightCode);
	for (const options of [
		{ name: "custom", appearance: "dark" },
		{ name: "system", appearance: "light" },
	] as const) {
		const other = { ...options, style: active.style.bind(active) };
		expect(minimalMint(base, other).heading("Title")).toBe("Title");
	}
	vi.stubEnv("NO_COLOR", "1");
	expect(minimalMint(base, active)).toBe(base);
	vi.unstubAllEnvs();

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
