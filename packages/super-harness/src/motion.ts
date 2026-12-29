// Lyra tool colors and motion, driven by the caller's redraw clock.
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, type RgbColorValue, rgbColor, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { getAppearance } from "./appearance.ts";
import { redactSecrets } from "./secrets.ts";

export interface MotionPreset {
	readonly color: RgbColorValue;
	readonly frames: readonly string[];
}

function preset(hex: number, frames: string): MotionPreset {
	return { color: rgbColor(hex >> 16, (hex >> 8) & 255, hex & 255), frames: frames.split(" ") };
}

export const motionPresets = {
	Read: preset(0x79ddf2, "▏··· ▕··· ·▏·· ··▏· ···▏ ··▏· ·▏··"),
	Write: preset(0xa6e88f, "▏ ▎ ▍ ▌ ▋ ▊ ▉ █"),
	Edit: preset(0xe2adff, "‹··› ·‹›· ·›‹· ›··‹"),
	Bash: preset(0xffbd73, "❯ ❯_ ❯▏ ❯_"),
	Grep: preset(0x73e9c5, "○··· ·○·· ··○· ···○ ··○· ·○··"),
	Find: preset(0x96bcff, "◜ ◝ ◞ ◟"),
	LS: preset(0xc3ccdd, "≡ ≡· ≡·· ≡···"),
	Research: preset(0x85bfff, "⋅ ⋅° ⋅°○ ⋅°○◎"),
	Coding: preset(0x80e3bf, "‹ › ‹› ‹/›"),
	Analyze: preset(0xc5acff, "▁▂▃ ▂▄▅ ▄▆▇ ▇▅▃ ▃▂▁"),
	Review: preset(0xf1a9d8, "[··] [•·] [·•] [··]"),
	Verify: preset(0x88e4b7, "◇ ◈ ◆ ◈"),
	Test: preset(0xb9e678, "□··· ■□·· ■■□· ■■■□"),
	Build: preset(0xf1c980, "▁ ▃ ▅ ▇ ▅ ▃"),
	Security: preset(0xff9c89, "⟨·⟩ ⟨•⟩ ⟨◆⟩ ⟨•⟩"),
	Browser: preset(0x6edceb, "◴ ◷ ◶ ◵"),
	AGY: preset(0xf6ad88, "» »· »·· »···"),
	Parallel: preset(0x8dd4ff, "⇉ ⇶ ⇉ ⇒"),
	Chain: preset(0xc6beff, "●─── ─●── ──●─ ───●"),
	Swarm: preset(0xedaff5, "∴ ∵ ∴ ⁙"),
	Factory: preset(0xf5cb81, "▣□□ □▣□ □□▣ □▣□"),
	Thinking: preset(0xabaeff, "· • ● •"),
	Working: preset(0xffbf4c, "⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏"),
	Streaming: preset(0x82e6ce, "▏ ▸▏ ▸▸▏ ▸▸▸▏"),
	MCP: preset(0x72d1ee, "·──· •──· ·•─· ·─•· ·──•"),
	Fallback: preset(0xffcb7a, "↳ ↳· ↳·· ↳··›"),
	Memory: preset(0xd6abf4, "▱ ▰ ▱▰ ▰▰"),
	Recovery: preset(0xffb888, "↶ ↺ ⟲ ↺"),
	Benchmark: preset(0xa6c6ff, "▂▂▂ ▂▄▂ ▂▄▆ ▂▄█"),
	Other: preset(0xb5c3d6, "· ·· ··· ··"),
} as const;

const byLabel = new Map(Object.entries(motionPresets).map(([name, value]) => [name.toUpperCase(), value]));

export function motionFrame(
	theme: Theme,
	name: string,
	now: number,
	reduced: boolean,
): { label: string; glyph: string } {
	const label = safeLabel(name);
	const { color, frames } = byLabel.get(label) ?? motionPresets.Other;
	const frame = frames[reduced ? 0 : Math.floor(now / 150) % frames.length];
	const padded = motionOff() ? "    " : frame + " ".repeat(4 - visibleWidth(frame));
	if (theme.name?.startsWith("lyra-"))
		return { label: theme.fg("toolTitle", label), glyph: theme.fg("toolTitle", padded) };
	const ansi = foregroundAnsi(color, theme.getColorMode());
	return { label: `${ansi}${label}\x1b[39m`, glyph: `${ansi}${padded}\x1b[39m` };
}

export function safeLabel(name: string): string {
	if (name.length > 128) return "…";
	const clean = stripVTControlCharacters(name).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
	const text = redactSecrets(clean).text.trim().toUpperCase();
	return visibleWidth(text) > 32 ? `${sliceByColumn(text, 0, 31, true)}…` : text || "…";
}

export function workingFrames(theme: Theme, name: string): string[] {
	if (motionOff()) return [];
	const count = reducedMotion() ? 1 : (byLabel.get(name) ?? motionPresets.Other).frames.length;
	return Array.from({ length: count }, (_, i) => motionFrame(theme, name, i * 150, false).glyph);
}

function motionOff(): boolean {
	return process.env.LYRA_REDUCED_MOTION === undefined && getAppearance().motion === "off";
}

export function reducedMotion(): boolean {
	return (
		process.env.TERM === "dumb" ||
		(process.env.LYRA_REDUCED_MOTION === undefined
			? getAppearance().motion !== "normal"
			: process.env.LYRA_REDUCED_MOTION === "1")
	);
}
