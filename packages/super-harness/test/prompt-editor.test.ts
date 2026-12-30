import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("LyraPromptEditor (compact open-rules composer)", () => {
	it("formats short uppercase model names and 5-level thinking badges", () => {
		expect(formatShortModelName("openai/GPT-6.3 Astra")).toBe("GPT-6.3 ASTRA");
		expect(formatShortThinkingLevel("minimal")).toBe("MIN");
		expect(formatShortThinkingLevel("low")).toBe("LOW");
		expect(formatShortThinkingLevel("medium")).toBe("MED");
		expect(formatShortThinkingLevel("high")).toBe("HIGH");
		expect(formatShortThinkingLevel("xhigh")).toBe("MAX");
	});

	it("renders compact 3-line open-rules input with placeholder and no box sides or inner controls", () => {
		const tui = new TuiMainScreen(new VirtualTerminal());
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme);
		editor.setBottomLabel("GPT-6.3 Astra · ChatGPT · medium");

		const lines = editor.render(76).map(plain);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe("─".repeat(76));
		expect(lines[1]).toContain("DESCRIBE A TASK OR ASK A QUESTION");
		expect(lines[2]).toBe("─".repeat(76));
		for (const line of lines) {
			expect(visibleWidth(line)).toBe(76);
			expect(line).not.toMatch(/[╭╮│╰╯]/);
			expect(line).not.toContain("+ @FILE");
			expect(line).not.toContain("[↑]");
			expect(line).not.toContain("AUTONOMY");
		}
	});

	it("renders multi-line input cleanly between open horizontal rules", () => {
		const tui = new TuiMainScreen(new VirtualTerminal());
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme);
		editor.setBottomLabel("GPT-6.3 Astra · xhigh");
		editor.setModeLabel("coding");
		editor.setText("first line\nsecond line");

		const lines = editor.render(64).map(plain);
		expect(lines).toHaveLength(4);
		expect(lines[0]).toBe("─".repeat(64));
		expect(lines[1]).toContain("first line");
		expect(lines[2]).toContain("second line");
		expect(lines[3]).toBe("─".repeat(64));
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(64);
			expect(line).not.toMatch(/[╭╮│╰╯]/);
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

	it("renders F1:SHORTCUTS on left and underlined short model with thinking level on right", () => {
		const raw = renderLyraFooterLine(fakeTheme, 80, {
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: 0 },
			cwd: "/tmp/repo",
			modelId: "openai/GPT-6.3 Astra",
			thinkingLevel: "medium",
			contextPercent: 24.2,
			pinnedHarnessId: "coding",
		});
		expect(raw).toContain("\x1b[4mGPT-6.3 ASTRA\x1b[24m");
		const line = plain(raw);
		expect(line).toContain("F1:SHORTCUTS  CODING");
		expect(line).toContain("GPT-6.3 ASTRA MED");
		expect(line).not.toContain("% CTX");
		expect(visibleWidth(line)).toBeLessThanOrEqual(80);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("debounces and renders dimmed LLM prompt suggestion while typing", async () => {
		vi.useFakeTimers();
		const tui = new TuiMainScreen(new VirtualTerminal());
		const renderSpy = vi.spyOn(tui, "requestRender");
		const suggestPrompt = vi.fn(async (_text: string, _signal: AbortSignal) => "e failing tests");
		const dimTrackingTheme = {
			...fakeTheme,
			fg: (token: string, text: string) => (token === "dim" ? `\x1b[2m${text}\x1b[22m` : text),
		} as unknown as Theme;
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => dimTrackingTheme, {
			suggestPrompt,
			suggestionDebounceMs: 100,
		});

		for (const ch of "fix th") editor.handleInput(ch);
		expect(suggestPrompt).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(100);
		expect(suggestPrompt).toHaveBeenCalledTimes(1);
		expect(suggestPrompt.mock.calls[0]?.[0]).toBe("fix th");
		expect(renderSpy).toHaveBeenCalled();

		const rawLines = editor.render(76);
		expect(rawLines[1]).toContain("\x1b[2me failing tests\x1b[22m");
		expect(visibleWidth(plain(rawLines[1]))).toBe(76);
	});

	it("keeps showing the remaining LLM suggestion without re-fetching while typing along it", async () => {
		vi.useFakeTimers();
		const tui = new TuiMainScreen(new VirtualTerminal());
		const suggestPrompt = vi.fn(async (_text: string, _signal: AbortSignal) => "e failing tests");
		const dimTrackingTheme = {
			...fakeTheme,
			fg: (token: string, text: string) => (token === "dim" ? `\x1b[2m${text}\x1b[22m` : text),
		} as unknown as Theme;
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => dimTrackingTheme, {
			suggestPrompt,
			suggestionDebounceMs: 50,
		});

		for (const ch of "fix th") editor.handleInput(ch);
		await vi.advanceTimersByTimeAsync(50);
		expect(suggestPrompt).toHaveBeenCalledTimes(1);

		editor.handleInput("e");
		editor.handleInput(" ");
		await vi.advanceTimersByTimeAsync(100);
		expect(suggestPrompt).toHaveBeenCalledTimes(1);
		expect(editor.render(76)[1]).toContain("\x1b[2mfailing tests\x1b[22m");
	});

	it("aborts in-flight LLM requests on divergence or clear and ignores stale responses", async () => {
		vi.useFakeTimers();
		const tui = new TuiMainScreen(new VirtualTerminal());
		const signals: AbortSignal[] = [];
		const resolvers: Array<(value: string | undefined) => void> = [];
		const suggestPrompt = vi.fn(
			(_text: string, signal: AbortSignal) =>
				new Promise<string | undefined>((resolve) => {
					signals.push(signal);
					resolvers.push(resolve);
				}),
		);
		const dimTrackingTheme = {
			...fakeTheme,
			fg: (token: string, text: string) => (token === "dim" ? `\x1b[2m${text}\x1b[22m` : text),
		} as unknown as Theme;
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => dimTrackingTheme, {
			suggestPrompt,
			suggestionDebounceMs: 50,
		});

		for (const ch of "fix") editor.handleInput(ch);
		await vi.advanceTimersByTimeAsync(50);
		expect(signals[0]?.aborted).toBe(false);

		editor.handleInput("z");
		expect(signals[0]?.aborted).toBe(true);
		resolvers[0]?.(" the old bug");
		await Promise.resolve();
		expect(editor.render(76)[1]).not.toContain("\x1b[2m");

		await vi.advanceTimersByTimeAsync(50);
		expect(signals).toHaveLength(2);
		editor.setText("");
		expect(signals[1]?.aborted).toBe(true);
		resolvers[1]?.(" stale");
		await Promise.resolve();
		expect(editor.render(76)[1]).not.toContain("stale");
	});

	it("accepts the LLM suggestion on Tab and Right Arrow", async () => {
		vi.useFakeTimers();
		const tui = new TuiMainScreen(new VirtualTerminal());
		const suggestPrompt = vi.fn(async (text: string) => (text === "explain h" ? "ow this works" : "urrent git diff"));

		const editorTab = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme, {
			suggestPrompt,
			suggestionDebounceMs: 50,
		});
		for (const ch of "explain h") editorTab.handleInput(ch);
		await vi.advanceTimersByTimeAsync(50);
		editorTab.handleInput("\t");
		expect(editorTab.getText()).toBe("explain how this works");
		expect(editorTab.getCursor()).toEqual({ line: 0, col: "explain how this works".length });

		const editorRight = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme, {
			suggestPrompt,
			suggestionDebounceMs: 50,
		});
		for (const ch of "review my c") editorRight.handleInput(ch);
		await vi.advanceTimersByTimeAsync(50);
		editorRight.handleInput("\x1b[C");
		expect(editorRight.getText()).toBe("review my current git diff");
		expect(editorRight.getCursor()).toEqual({ line: 0, col: "review my current git diff".length });
	});

	it("normalizes LLM responses that echo the prefix, wrap in quotes, or include extra lines", async () => {
		vi.useFakeTimers();
		const tui = new TuiMainScreen(new VirtualTerminal());
		const suggestPrompt = vi.fn(async () => '"fix the login bug"\nextra explanation');
		const dimTrackingTheme = {
			...fakeTheme,
			fg: (token: string, text: string) => (token === "dim" ? `\x1b[2m${text}\x1b[22m` : text),
		} as unknown as Theme;
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => dimTrackingTheme, {
			suggestPrompt,
			suggestionDebounceMs: 50,
		});

		for (const ch of "fix th") editor.handleInput(ch);
		await vi.advanceTimersByTimeAsync(50);
		expect(editor.render(76)[1]).toContain("\x1b[2me login bug\x1b[22m");
	});

	it("does not query the LLM for short input, slash commands, @ mentions, multiline, or mid-line cursor", async () => {
		vi.useFakeTimers();
		const tui = new TuiMainScreen(new VirtualTerminal());
		const suggestPrompt = vi.fn(async () => " suggestion");
		const editor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme, {
			suggestPrompt,
			suggestionDebounceMs: 50,
		});

		for (const ch of "fi") editor.handleInput(ch);
		await vi.advanceTimersByTimeAsync(100);

		editor.setText("");
		for (const ch of "/he") editor.handleInput(ch);
		await vi.advanceTimersByTimeAsync(100);

		editor.setText("");
		for (const ch of "check @file") editor.handleInput(ch);
		await vi.advanceTimersByTimeAsync(100);

		editor.setText("fix th\nsecond");
		editor.handleInput("!");
		await vi.advanceTimersByTimeAsync(100);

		editor.setText("fix th");
		editor.handleInput("\x1b[D");
		await vi.advanceTimersByTimeAsync(100);

		expect(suggestPrompt).not.toHaveBeenCalled();
	});

	it("swallows provider errors quietly and clips long suggestions without overflowing", async () => {
		vi.useFakeTimers();
		const tui = new TuiMainScreen(new VirtualTerminal());
		const failing = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme, {
			suggestPrompt: vi.fn(async () => {
				throw new Error("network down");
			}),
			suggestionDebounceMs: 50,
		});
		for (const ch of "fix th") failing.handleInput(ch);
		await vi.advanceTimersByTimeAsync(50);
		expect(failing.getText()).toBe("fix th");

		const longEditor = new LyraPromptEditor(tui, editorTheme, new KeybindingsManager(), () => fakeTheme, {
			suggestPrompt: async () => "is extraordinarily long prompt suggestion that exceeds narrow terminals",
			suggestionDebounceMs: 50,
		});
		for (const ch of "fix th") longEditor.handleInput(ch);
		await vi.advanceTimersByTimeAsync(50);
		for (const width of [12, 20, 32, 48]) {
			for (const line of longEditor.render(width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});
});
