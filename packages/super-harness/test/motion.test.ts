// Lyra motion timing, terminal colors and safe fixed-width rendering.
import { stripVTControlCharacters as plain } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { motionFrame, motionPresets, reducedMotion } from "../src/motion.ts";

const theme = { getColorMode: () => "truecolor" } as Theme;

describe("motionFrame", () => {
	it("covers all 30 labels", () => {
		expect(Object.keys(motionPresets)).toEqual([
			"Read",
			"Write",
			"Edit",
			"Bash",
			"Grep",
			"Find",
			"LS",
			"Research",
			"Coding",
			"Analyze",
			"Review",
			"Verify",
			"Test",
			"Build",
			"Security",
			"Browser",
			"AGY",
			"Parallel",
			"Chain",
			"Swarm",
			"Factory",
			"Thinking",
			"Working",
			"Streaming",
			"MCP",
			"Fallback",
			"Memory",
			"Recovery",
			"Benchmark",
			"Other",
		]);
	});

	it.each(Object.entries(motionPresets))("cycles %s in four cells and freezes on its first frame", (name, preset) => {
		const { r, g, b } = preset.color;
		const ansi = `\x1b[38;2;${r};${g};${b}m`;
		const first = motionFrame(theme, name, 0, false);
		expect(first.label).toBe(`${ansi}${name.toUpperCase()}\x1b[39m`);
		expect(new Set(preset.frames).size).toBeGreaterThan(1);
		for (const [index, frame] of preset.frames.entries()) {
			const now = index * 150;
			const current = motionFrame(theme, name.toLowerCase(), now, false);
			expect(current.label).toBe(first.label);
			expect(current.glyph).toBe(`${ansi}${frame.padEnd(4)}\x1b[39m`);
			expect(visibleWidth(current.glyph)).toBe(4);
			expect(motionFrame(theme, name, now + 149, false)).toEqual(current);
			expect(motionFrame(theme, name, now, true)).toEqual(first);
		}
		expect(motionFrame(theme, name, preset.frames.length * 150, false)).toEqual(first);
	});

	it("honors indexed terminal colors for both fields", () => {
		const indexed = { getColorMode: () => "256color" } as Theme;
		const { label, glyph } = motionFrame(indexed, "Read", 150, false);
		expect(label).toMatch(/^\x1b\[38;5;\d+mREAD\x1b\[39m$/);
		expect(glyph).toBe(label.replace("READ", "▕···"));
	});

	it("keeps an unknown name with the Other palette and frames", () => {
		const { label, glyph } = motionFrame(theme, "custom_tool", 150, false);
		expect(label).toBe("\x1b[38;2;181;195;214mCUSTOM_TOOL\x1b[39m");
		expect(glyph).toBe("\x1b[38;2;181;195;214m··  \x1b[39m");
	});

	it("strips terminal controls and bounds and redacts names before display", () => {
		const label = (name: string) => motionFrame(theme, name, 0, false).label;
		expect(label(" \x1b[2J\nre\u202ead\u2028 ")).toBe("\x1b[38;2;121;221;242mREAD\x1b[39m");
		expect(plain(label(`sk-${"a".repeat(26)}`))).toContain("[REDACTED_SECRET:");
		expect(visibleWidth(label("界".repeat(40)))).toBeLessThanOrEqual(32);
		expect(plain(label("x".repeat(129)))).toBe("…");
		expect(plain(label("\n"))).toBe("…");
	});
});

describe("reducedMotion", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("respects the Lyra opt-out and dumb terminals independently", () => {
		vi.stubEnv("TERM", "xterm-256color");
		vi.stubEnv("LYRA_REDUCED_MOTION", undefined);
		expect(reducedMotion()).toBe(false);
		vi.stubEnv("LYRA_REDUCED_MOTION", "1");
		expect(reducedMotion()).toBe(true);
		vi.stubEnv("LYRA_REDUCED_MOTION", "0");
		expect(reducedMotion()).toBe(false);
		vi.stubEnv("TERM", "dumb");
		expect(reducedMotion()).toBe(true);
	});
});
