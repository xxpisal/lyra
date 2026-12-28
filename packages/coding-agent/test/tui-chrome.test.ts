import { setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { AgentSession } from "../src/core/agent-session.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { ShortcutBar } from "../src/modes/interactive/components/shortcut-bar.ts";
import { TopStatusBar } from "../src/modes/interactive/components/top-status.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { getEditorTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function createSession(): AgentSession {
	return {
		sessionManager: {
			getCwd: () => "/tmp/demo-repo",
		},
		getContextUsage: () => ({ tokens: 9500, contextWindow: 500000, percent: 1.9 }),
		model: { contextWindow: 500000 },
	} as unknown as AgentSession;
}

describe("interactive TUI chrome", () => {
	test("top status bar shows cwd and context tokens", () => {
		initTheme("dark");
		const bar = new TopStatusBar(createSession());
		const line = stripAnsi(bar.render(80)[0] ?? "");
		expect(line).toContain("/tmp/demo-repo");
		expect(line).toContain("9.5K / 500K");
	});

	test("user prompt renders as a shaded band with chevron and timestamp", () => {
		initTheme("dark");
		const component = new UserMessageComponent(
			"ship the restyle",
			undefined,
			1,
			[],
			undefined,
			"2026-12-27T09:05:00.000Z",
		);
		const plain = stripAnsi(component.render(60).join("\n"));
		expect(plain).toContain("›");
		expect(plain).toContain("ship the restyle");
		expect(plain).toMatch(/\d{2}:\d{2} (AM|PM)/);
	});

	test("boxed editor shows the prompt chevron and model/mode border label", () => {
		initTheme("dark");
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal(60, 12)), getEditorTheme(), keybindings);
		editor.setBottomLabel("Grok 4.7 (medium) · factory");
		const lines = editor.render(60).map((line) => stripAnsi(line));
		expect(lines[0]).toMatch(/^┌─+┐$/);
		expect(lines.some((line) => line.includes("›"))).toBe(true);
		expect(lines.at(-1)).toContain("Grok 4.7 (medium) · factory");
		expect(lines.at(-1)).toMatch(/^└─+.*┘$/);
	});

	test("shortcut strip lists real mode, cancel, and shortcuts bindings", () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		const line = stripAnsi(new ShortcutBar().render(80)[0] ?? "");
		expect(line).toContain("mode");
		expect(line).toContain("cancel");
		expect(line).toContain("shortcuts");
	});
});
