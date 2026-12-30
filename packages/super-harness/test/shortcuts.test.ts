import { stripVTControlCharacters as plain } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../coding-agent/src/core/keybindings.ts";
import { getThemeByName } from "../../coding-agent/src/modes/interactive/theme/theme.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { registerLyraShortcuts } from "../src/shortcuts.ts";

describe("registerLyraShortcuts", () => {
	it("registers f1, alt+k, ctrl+r, and ctrl+n without colliding with core editor keys", async () => {
		const shortcuts = new Map<string, { description?: string; handler: (ctx: ExtensionContext) => unknown }>();
		const pi = {
			registerShortcut(key: string, spec: { description?: string; handler: (ctx: ExtensionContext) => unknown }) {
				shortcuts.set(key, spec);
			},
		} as unknown as ExtensionAPI;

		const cycleThinking = vi.fn(() => "Thinking level: high");
		const toggleDashboard = vi.fn(() => true);
		const sessionSummary = vi.fn(() => "Model: test | Spend: $0.0000");
		const toggleVoice = vi.fn();
		const paste = new KeybindingsManager().getKeys("app.clipboard.pasteImage").includes("alt+v");
		registerLyraShortcuts(pi, { cycleThinking, toggleDashboard, sessionSummary, toggleVoice });

		expect([...shortcuts.keys()].sort()).toEqual([
			"alt+k",
			"alt+r",
			"alt+s",
			"alt+t",
			...(paste ? [] : ["alt+v"]),
			"f1",
		]);

		const notify = vi.fn();
		const custom = vi.fn(async (factory: Parameters<ExtensionContext["ui"]["custom"]>[0]) => {
			const done = vi.fn();
			const tui = new TuiMainScreen(new VirtualTerminal());
			const comp = await factory(tui, getThemeByName("dark")!, new KeybindingsManager(), done);
			const rendered = comp.render(80).map(plain);
			expect(rendered[0]).toContain("LYRA SHORTCUTS");
			expect(rendered.join("\n")).toContain("F1 / ALT+K");
			expect(rendered.join("\n")).toContain("ALT+R");
			for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
			comp.handleInput!("\x1b");
			expect(done).toHaveBeenCalledTimes(1);
		});
		const ctx = {
			mode: "tui",
			hasUI: true,
			ui: { notify, custom },
		} as unknown as ExtensionContext;

		if (!paste) {
			await shortcuts.get("alt+v")!.handler(ctx);
			expect(toggleVoice).toHaveBeenCalledExactlyOnceWith(ctx);
		}
		await shortcuts.get("f1")!.handler(ctx);
		expect(custom).toHaveBeenCalledTimes(1);

		await shortcuts.get("alt+r")!.handler(ctx);
		expect(toggleDashboard).toHaveBeenCalledExactlyOnceWith(ctx);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("dashboard shown"), "info");

		await shortcuts.get("alt+t")!.handler(ctx);
		expect(cycleThinking).toHaveBeenCalledExactlyOnceWith(ctx);
		expect(notify).toHaveBeenCalledWith("Thinking level: high", "info");

		await shortcuts.get("alt+s")!.handler(ctx);
		expect(sessionSummary).toHaveBeenCalledExactlyOnceWith(ctx);
		expect(notify).toHaveBeenCalledWith("Model: test | Spend: $0.0000", "info");
	});
});
