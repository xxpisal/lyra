import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { KeybindingsManager } from "../../coding-agent/src/core/keybindings.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { renderLyraFooterLine, renderLyraHeaderLines } from "../src/header.ts";
import { formatShortModelName, formatShortThinkingLevel, LyraPromptEditor } from "../src/prompt-editor.ts";

const plain = (text: string) => stripVTControlCharacters(text.replace(/\x1b_[^\x07]*\x07/g, ""));

const identity = (text: string) => text;
const editorTheme = {
	borderColor: identity,
	selectList: {
		selectedPrefix: identity,
		selectedText: identity,
		description: identity,
		scrollInfo: identity,
		noMatch: identity,
	},
};
const fakeTheme = {
	getColorMode: () => "truecolor" as const,
	fg: (_token: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

describe("LyraPromptEditor (Prototype 5 uppercase rounded composer)", () => {
	it("formats short uppercase model names and 5-level thinking badges", () => {
		expect(formatShortModelName("openai/GPT-6.3 Astra")).toBe("GPT-6.3 ASTRA");
		expect(formatShortThinkingLevel("minimal")).toBe("MIN");
		expect(formatShortThinkingLevel("low")).toBe("LOW");
		expect(formatShortThinkingLevel("medium")).toBe("MED");
		expect(formatShortThinkingLevel("high")).toBe("HIGH");
		expect(formatShortThinkingLevel("xhigh")).toBe("MAX");
	});

	it("renders all-uppercase rounded box with no autonomy meter, short model, and thinking level", () => {
		const tui = new TuiMainScreen(new VirtualTerminal());
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme);
		editor.setBottomLabel("GPT-6.3 Astra · ChatGPT · medium");

		const lines = editor.render(76).map(plain);
		expect(lines).toHaveLength(5);
		expect(lines[0]).toBe(`╭${"─".repeat(74)}╮`);
		expect(lines[1]).toContain("DESCRIBE A TASK OR ASK A QUESTION");
		expect(lines[3]).toContain("+ @FILE");
		expect(lines[3]).not.toContain("AUTONOMY");
		expect(lines[3]).not.toContain("Autonomy");
		expect(lines[3]).toContain("GPT-6.3 ASTRA MED [↑]");
		expect(lines[4]).toBe(`╰${"─".repeat(74)}╯`);
		for (const line of lines) {
			expect(visibleWidth(line)).toBe(76);
		}
	});

	it("renders multi-line input and optional uppercase mode badge cleanly inside the box", () => {
		const tui = new TuiMainScreen(new VirtualTerminal());
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme);
		editor.setBottomLabel("GPT-6.3 Astra · xhigh");
		editor.setModeLabel("coding");
		editor.setText("first line\nsecond line");

		const lines = editor.render(64).map(plain);
		expect(lines).toHaveLength(6);
		expect(lines[1]).toContain("first line");
		expect(lines[2]).toContain("second line");
		expect(lines[4]).toContain("+ @FILE  CODING");
		expect(lines[4]).toContain("GPT-6.3 ASTRA MAX [↑]");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(64);
		}
	});

	it("clips long labels to fit narrow widths without overflowing", () => {
		const tui = new TuiMainScreen(new VirtualTerminal());
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme);
		editor.setBottomLabel("Very Long Provider Model Name · xhigh");

		for (const width of [6, 12, 24, 40, 60]) {
			for (const line of editor.render(width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});

	it("renders the inline hairline header bridging cwd and context readout", () => {
		const lines = renderLyraHeaderLines(fakeTheme, 60, {
			harnessCount: 4,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: 0 },
			cwd: "/tmp/repo",
			contextTokens: 11000,
			contextWindow: 500000,
			monthReadout: "",
		}).map(plain);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/^ {2}\/tmp\/repo ─+ 11K \/ 500K {2}$/);
		expect(visibleWidth(lines[0])).toBe(60);
	});

	it("aligns context percentage on the right of the shortcut footer when present", () => {
		const line = plain(
			renderLyraFooterLine(fakeTheme, 80, {
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: 0 },
				cwd: "/tmp/repo",
				contextPercent: 24.2,
			}),
		);
		expect(line).toContain("F1:SHORTCUTS");
		expect(line).toContain("24% CTX");
		expect(visibleWidth(line)).toBeLessThanOrEqual(80);
	});
});
