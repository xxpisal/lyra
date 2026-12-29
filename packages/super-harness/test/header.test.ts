import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadThemeFromPath } from "../../coding-agent/src/modes/interactive/theme/theme.ts";
import * as appearance from "../src/appearance.ts";
import { renderLyraIdleLogoLines } from "../src/header.ts";

const path = fileURLToPath(new URL("../src/themes/lyra-prism-twilight.json", import.meta.url));
const theme = loadThemeFromPath(path, "truecolor");

describe("Lyra startup pinwheel", () => {
	beforeEach(() => {
		vi.stubEnv("TERM", "xterm-256color");
		vi.stubEnv("LYRA_ICONS", undefined);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it("uses icon overrides ahead of preferences but never draws the mark on dumb terminals", () => {
		const defaults = appearance.getAppearance();
		const preferences = vi.spyOn(appearance, "getAppearance");
		preferences.mockReturnValue({ ...defaults, icons: "nerd" });
		vi.stubEnv("LYRA_ICONS", "off");
		expect(renderLyraIdleLogoLines(theme, 80, "model")[1]).not.toContain("⢀⣤⠤⠤⠄");
		preferences.mockReturnValue({ ...defaults, icons: "off" });
		vi.stubEnv("LYRA_ICONS", "unicode");
		expect(renderLyraIdleLogoLines(theme, 80, "model")[1]).toContain("⢀⣤⠤⠤⠄");
		vi.stubEnv("TERM", "dumb");
		expect(renderLyraIdleLogoLines(theme, 80, "model")[1]).not.toContain("⢀⣤⠤⠤⠄");
	});

	it("centers the mark and wordmark together without recoloring the captions", () => {
		const rows = renderLyraIdleLogoLines(theme, 79, "model", "update");
		expect(rows[1]).toContain("\x1b[38;2;163;255;223m  ⢀⣤⠤⠤⠄");
		expect(rows[3]).toContain(theme.fg("accent", "⠈⢦⣀⣈⡅ ⡿"));
		for (const row of rows.slice(0, 6)) expect(stripVTControlCharacters(row).search(/[█╚]/)).toBe(29);
		expect(rows.slice(6).map((row) => row.trimStart())).toEqual([
			"",
			theme.fg("muted", "Personal AI Engineering Agent"),
			theme.fg("text", "Created by Pisal HENG"),
			theme.fg("dim", "model"),
			theme.fg("dim", "update"),
		]);
	});

	it("drops the mark before shrinking the wordmark and respects 256-color terminals", () => {
		const indexed = loadThemeFromPath(path, "256color");
		for (const width of [4, 17, 30, 38, 39]) {
			const rows = renderLyraIdleLogoLines(indexed, width, "model");
			expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
			expect(rows).toHaveLength(width >= 30 ? 10 : width >= 17 ? 5 : 2);
			expect(rows.join("")).not.toContain("\x1b[38;2;");
			expect(rows[1].includes("⢀⣤⠤⠤⠄")).toBe(width === 39);
		}
	});

	it("honors disabled icons and minimal or hidden welcomes", () => {
		const defaults = appearance.getAppearance();
		const preferences = vi.spyOn(appearance, "getAppearance");
		preferences.mockReturnValue({ ...defaults, icons: "off" });
		expect(stripVTControlCharacters(renderLyraIdleLogoLines(theme, 80, "model")[1]).trimStart()).toMatch(/^██║/);
		preferences.mockReturnValue({ ...defaults, welcome: "minimal" });
		expect(renderLyraIdleLogoLines(theme, 80, "model").map((row) => stripVTControlCharacters(row).trim())).toEqual([
			"LYRA",
			"model",
		]);
		preferences.mockReturnValue({ ...defaults, welcome: "off" });
		expect(renderLyraIdleLogoLines(theme, 80, "model")).toEqual([]);
	});
});
