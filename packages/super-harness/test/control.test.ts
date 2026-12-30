// Exercise /control through the registered command and Pi's keyboard bindings.
import { stripVTControlCharacters as plain } from "node:util";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { TuiMainScreen } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createEventBus } from "../../coding-agent/src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../coding-agent/src/core/extensions/loader.ts";
import { KeybindingsManager } from "../../coding-agent/src/core/keybindings.ts";
import { getThemeByName } from "../../coding-agent/src/modes/interactive/theme/theme.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { registerControl } from "../src/control.ts";

const enter = "\r";
const esc = "\x1b";

async function setup(...keys: string[]) {
	const extension = await loadExtensionFromFactory(
		registerControl,
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
	);
	const screens: string[] = [];
	const custom = vi.fn(async (factory: Parameters<ExtensionCommandContext["ui"]["custom"]>[0]) => {
		const done = vi.fn<(result: unknown) => void>();
		const menu = await factory(
			new TuiMainScreen(new VirtualTerminal()),
			getThemeByName("dark")!,
			new KeybindingsManager(),
			done,
		);
		for (const key of keys) {
			screens.push(menu.render(90).map(plain).join("\n"));
			menu.handleInput!(key);
		}
		expect(done).toHaveBeenCalledOnce();
		return done.mock.calls[0][0];
	});
	const ui = { custom, setEditorText: vi.fn(), notify: vi.fn() };
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui,
		model: { provider: "local", id: "small", apiKey: "private-value" },
		getContextUsage: () => ({ tokens: 720, contextWindow: 1000, percent: 72 }),
	} as unknown as ExtensionCommandContext;
	const run = () => extension.commands.get("control")!.handler("", ctx);
	return { run, ctx, ui, screens };
}

describe("/control", () => {
	it("filters a category and its commands, keeping the current session visible", async () => {
		const { run, ui, screens } = await setup(..."history", enter, ..."smart", enter);
		await run();
		expect(screens.at(-1)).toContain("History & recovery");
		expect(screens.at(-1)).toContain("local/small");
		expect(screens.at(-1)).toContain("72% used · 280 of 1000 tokens left");
		expect(ui.setEditorText).toHaveBeenCalledExactlyOnceWith("/recovery smart");
	});

	it.each([
		"autopilot",
		"mission",
		"ghost",
		"brain",
		"context",
		"forge",
		"council",
		"timeline",
		"pr",
		"watch",
		"heal",
		"simulate",
		"dna",
		"design",
		"recovery smart",
		"dashboard",
		"budget",
	])("searches directly for /%s and only drafts it", async (name) => {
		const { run, ui } = await setup(...`/${name}`, enter);
		await run();
		expect(ui.setEditorText).toHaveBeenCalledExactlyOnceWith(`/${name}`);
	});

	it("leaves the editor untouched on empty results and cancellation", async () => {
		const { run, ui } = await setup(..."zzz", enter, esc);
		await run();
		expect(ui.setEditorText).not.toHaveBeenCalled();
	});

	it("reports unknown usage after compaction without stale session data in RPC", async () => {
		const { run, ctx, ui } = await setup();
		ctx.mode = "rpc";
		await run();
		ctx.getContextUsage = () => ({ tokens: null, contextWindow: 1000, percent: null });
		ctx.model = undefined;
		await run();
		expect(ui.notify.mock.calls[0][0]).not.toContain("private-value");
		const report = ui.notify.mock.calls[1][0];
		expect(report).toContain("none selected");
		expect(report).toContain("usage unknown");
		expect(report).not.toContain("72%");
		expect(report).toContain("/recovery smart");
		expect(ui.custom).not.toHaveBeenCalled();
		expect(ui.setEditorText).not.toHaveBeenCalled();
	});

	it("prints a plain report without a UI or a context estimate", async () => {
		const { run, ctx, ui } = await setup();
		ctx.mode = "json";
		ctx.hasUI = false;
		ctx.getContextUsage = () => undefined;
		const output = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await run();
			expect(output).toHaveBeenCalledWith(expect.stringContaining("Context: usage unknown"));
			expect(output).toHaveBeenCalledWith(expect.stringContaining("/autopilot"));
			expect(ui.custom).not.toHaveBeenCalled();
			expect(ui.setEditorText).not.toHaveBeenCalled();
		} finally {
			output.mockRestore();
		}
	});
});
