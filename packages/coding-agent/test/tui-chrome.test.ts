import { getKeybindings, setKeybindings, TuiMainScreen } from "@earendil-works/pi-tui";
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
		const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal(60, 12)), getEditorTheme(), keybindings);
		editor.setText("Check /tmp/demo-repo");
		editor.setBottomLabel("GPT-6.3 Astra · medium");
		const lines = editor.render(60).map((line) => stripAnsi(line));
		expect(lines[0]).toMatch(/^┌─+┐$/);
		expect(lines.some((line) => line.includes("› Check /tmp/demo-repo"))).toBe(true);
		expect(lines.at(-1)).toContain("GPT-6.3 ASTRA · MEDIUM");
		expect(lines.at(-1)).toMatch(/^└─+.*┘$/);
	});

	test("shortcut strip lists real mode, cancel, and shortcuts bindings", () => {
		initTheme("dark");
		const previous = getKeybindings();
		try {
			setKeybindings(new KeybindingsManager({ "app.thinking.cycle": "ctrl+g" }));
			const line = stripAnsi(new ShortcutBar().render(80)[0] ?? "");
			expect(line).toBe("  CTRL+G:MODE   ESCAPE:CANCEL   CTRL+O:SHORTCUTS");
		} finally {
			setKeybindings(previous);
		}
	});
});
