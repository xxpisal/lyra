import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { KeybindingsManager } from "../../coding-agent/src/core/keybindings.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { renderLyraFooterLine, renderLyraHeaderLines } from "../src/header.ts";
import { LyraPromptEditor } from "../src/prompt-editor.ts";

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

describe("LyraPromptEditor (hairline single-line)", () => {
	it("renders a single top hairline and inline right-aligned model label when short", () => {
		const tui = new TuiMainScreen(new VirtualTerminal());
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme);
		editor.setBottomLabel("Claude Sonnet 4.5 · medium");
		editor.setText("hello");

		const lines = editor.render(60).map(plain);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toBe("─".repeat(60));
		expect(lines[1]).toMatch(/^ {2}› hello\s+CLAUDE SONNET 4\.5 · MEDIUM {2}$/);
		expect(visibleWidth(lines[1])).toBe(60);
	});

	it("moves the model label onto the top hairline for multi-line input", () => {
		const tui = new TuiMainScreen(new VirtualTerminal());
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme);
		editor.setBottomLabel("GPT-5.3 · high");
		editor.setText("first line\nsecond line");

		const lines = editor.render(48).map(plain);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toMatch(/^─+ GPT-5\.3 · HIGH ──$/);
		expect(lines[1]).toMatch(/^ {2}› first line/);
		expect(lines[2]).toMatch(/^ {4}second line/);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(48);
		}
	});

	it("clips long labels to fit narrow widths", () => {
		const tui = new TuiMainScreen(new VirtualTerminal());
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme);
		editor.setBottomLabel("Very Long Provider Model Name · xhigh");

		for (const width of [6, 12, 24, 40]) {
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
		expect(line).toContain(":MODE");
		expect(line).toContain("24% CTX");
		expect(visibleWidth(line)).toBeLessThanOrEqual(80);
	});
});
