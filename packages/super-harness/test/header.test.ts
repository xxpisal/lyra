import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadThemeFromPath } from "../../coding-agent/src/modes/interactive/theme/theme.ts";
import * as appearance from "../src/appearance.ts";
import { renderLyraIdleLogoLines } from "../src/header.ts";

const path = fileURLToPath(new URL("../src/themes/lyra-prism-twilight.json", import.meta.url));
const theme = loadThemeFromPath(path, "truecolor");

describe("Lyra startup XL Braille pinwheel + compact block LYRA", () => {
	beforeEach(() => {
		vi.stubEnv("TERM", "xterm-256color");
		vi.stubEnv("LYRA_ICONS", undefined);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it("uses icon overrides ahead of preferences and never draws Braille pinwheel on dumb terminals", () => {
		const defaults = appearance.getAppearance();
		const preferences = vi.spyOn(appearance, "getAppearance");
		preferences.mockReturnValue({ ...defaults, icons: "nerd" });
		vi.stubEnv("LYRA_ICONS", "off");
		expect(renderLyraIdleLogoLines(theme, 80, "model").join("\n")).not.toContain("⠰⢾⣿⣿⡷⠆");

		preferences.mockReturnValue({ ...defaults, icons: "off" });
		vi.stubEnv("LYRA_ICONS", "unicode");
		expect(renderLyraIdleLogoLines(theme, 80, "model").join("\n")).toContain("⠰⢾⣿⣿⡷⠆");

		vi.stubEnv("TERM", "dumb");
		expect(renderLyraIdleLogoLines(theme, 80, "model").join("\n")).not.toContain("⠰⢾⣿⣿⡷⠆");
	});

	it("renders XL Braille pinwheel above compact 3-row block LYRA and captions", () => {
		const rows = renderLyraIdleLogoLines(theme, 80, "model", "update");
		expect(rows[0]).toContain("\x1b[38;2;163;255;223m");
		expect(rows[6]).toContain("⠰⢾⣿⣿⡷⠆");
		const plain = rows.map((row) => stripVTControlCharacters(row).trim());
		expect(plain).toContain("█   ▀▄ ▄▀ █▀▀▄ ▄▀█");
		expect(plain).toContain("▀▀▀   █   ▀  ▀ ▀ ▀");
		expect(plain).toContain("PERSONAL AI ENGINEERING AGENT");
		expect(plain).toContain("CREATED BY PISAL HENG");
		expect(plain).toContain("MODEL");
		expect(plain).toContain("UPDATE");
	});

	it("drops the pinwheel on narrow widths and respects 256-color terminals", () => {
		const indexed = loadThemeFromPath(path, "256color");
		for (const width of [8, 18, 30, 34, 60]) {
			const rows = renderLyraIdleLogoLines(indexed, width, "model");
			expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
			expect(rows.join("")).not.toContain("\x1b[38;2;");
			expect(rows.join("\n").includes("⠰⢾⣿⣿⡷⠆")).toBe(width >= 34);
		}
	});

	it("honors disabled icons and minimal or hidden welcomes", () => {
		const defaults = appearance.getAppearance();
		const preferences = vi.spyOn(appearance, "getAppearance");
		preferences.mockReturnValue({ ...defaults, icons: "off" });
		const noIcons = renderLyraIdleLogoLines(theme, 80, "model").map((row) => stripVTControlCharacters(row).trim());
		expect(noIcons[0]).toBe("█   ▀▄ ▄▀ █▀▀▄ ▄▀█");

		preferences.mockReturnValue({ ...defaults, welcome: "minimal" });
		expect(renderLyraIdleLogoLines(theme, 80, "model").map((row) => stripVTControlCharacters(row).trim())).toEqual([
			"LYRA",
			"model",
		]);

		preferences.mockReturnValue({ ...defaults, welcome: "off" });
		expect(renderLyraIdleLogoLines(theme, 80, "model")).toEqual([]);
	});
});
