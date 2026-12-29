import { stripVTControlCharacters as plain } from "node:util";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type Component, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createEventBus } from "../../coding-agent/src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../coding-agent/src/core/extensions/loader.ts";
import { KeybindingsManager } from "../../coding-agent/src/core/keybindings.ts";
import { getThemeByName } from "../../coding-agent/src/modes/interactive/theme/theme.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { withSubcommandMenus } from "../src/subcommand-view.ts";

type UI = ExtensionCommandContext["ui"];
const down = "\x1b[B";
const right = "\x1b[C";
const enter = "\r";
const esc = "\x1b";

function press(menu: Component, ...keys: string[]) {
	for (const key of keys) menu.handleInput!(key);
}

async function register(name: string, interact?: (menu: Component) => void) {
	const handler = vi.fn(async (_args: string, _ctx: ExtensionCommandContext) => {});
	const status = vi.fn(() => ["Session: $1.25 / Unlimited", "Tokens: 120 / 500"]);
	const extension = await loadExtensionFromFactory(
		(api) => withSubcommandMenus(api, status).registerCommand(name, { handler }),
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
	);
	const input = vi.fn<UI["input"]>();
	const confirm = vi.fn<UI["confirm"]>();
	const custom = vi.fn(async (factory: Parameters<UI["custom"]>[0]) => {
		const done = vi.fn<(result: unknown) => void>();
		const tui = new TuiMainScreen(new VirtualTerminal());
		const menu = await factory(tui, getThemeByName("dark")!, new KeybindingsManager(), done);
		interact?.(menu);
		expect(done).toHaveBeenCalledTimes(1);
		return done.mock.calls[0][0];
	});
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: { input, confirm, custom, notify: vi.fn() },
	} as unknown as ExtensionCommandContext;
	const run = extension.commands.get(name)!.handler;
	return { run, ctx, handler, status, custom, input, confirm };
}

describe("withSubcommandMenus", () => {
	it("filters each level independently and restores the parent selection on Escape", async () => {
		const { run, ctx, handler } = await register("fallback", (menu) => {
			press(menu, ..."paid", right, ..."off");
			expect(menu.render(80).map(plain)).toContain("› Off");
			press(menu, esc);
			const parent = menu.render(80).map(plain);
			expect(parent[0]).toContain("1/1");
			expect(parent).toContain("› Paid models  ›");
			press(menu, enter, down, enter);
		});
		await run("", ctx);
		expect(handler).toHaveBeenCalledExactlyOnceWith("paid off", ctx);
	});

	it("ignores Enter with no matches and cancels at the root without dispatch", async () => {
		const { run, ctx, handler } = await register("budget", (menu) => {
			press(menu, ..."zzz", enter);
			expect(menu.render(80).map(plain)).toContain("  No matches");
			press(menu, esc);
		});
		await run("", ctx);
		expect(handler).not.toHaveBeenCalled();
	});

	it("prompts for a nested limit and dispatches the trimmed, prefixed value after approval", async () => {
		const { run, ctx, handler, input, confirm } = await register("budget", (menu) => {
			press(menu, ..."token", enter, enter);
		});
		input.mockResolvedValue("  2500  ");
		confirm.mockResolvedValue(true);
		await run("", ctx);
		expect(input).toHaveBeenCalledExactlyOnceWith("Maximum tokens (positive whole number)");
		expect(confirm).toHaveBeenCalledExactlyOnceWith("Set limit", "Set the session token limit?");
		expect(handler).toHaveBeenCalledExactlyOnceWith("tokens 2500", ctx);
	});

	it.each([undefined, "   "])("stops before confirmation for input %j", async (value) => {
		const { run, ctx, handler, input, confirm } = await register("budget", (menu) => press(menu, down, enter));
		input.mockResolvedValue(value);
		await run("", ctx);
		expect(input).toHaveBeenCalledWith("Session limit in USD");
		expect(confirm).not.toHaveBeenCalled();
		expect(handler).not.toHaveBeenCalled();
	});

	it.each([
		["budget", "session spending", "monthly off"],
		["agy", "send a task", "cancel"],
		["subscribe", "reminder", "2000m"],
	])("rejects a different action entered in a /%s prompt", async (name, filter, value) => {
		const { run, ctx, handler, input, confirm } = await register(name, (menu) => press(menu, ...filter, enter));
		input.mockResolvedValue(value);
		await run("", ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Invalid input"), "warning");
		expect(handler).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
	});

	it("dispatches 50-task and Claude benchmark options and /subscribe actions", async () => {
		const bench = await register("benchmark", (menu) => {
			press(menu, ..."installed", enter, ..."50", down, enter);
		});
		await bench.run("", bench.ctx);
		expect(bench.handler).toHaveBeenCalledExactlyOnceWith("installed 50 claude", bench.ctx);

		const sub = await register("subscribe", (menu) => {
			press(menu, ..."reminder", enter);
		});
		sub.input.mockResolvedValue("15m");
		await sub.run("", sub.ctx);
		expect(sub.handler).toHaveBeenCalledExactlyOnceWith("remind 15m", sub.ctx);

		const cancelSub = await register("subscribe", (menu) => {
			press(menu, ..."cancel", enter);
		});
		cancelSub.confirm.mockResolvedValue(false);
		await cancelSub.run("", cancelSub.ctx);
		expect(cancelSub.confirm).toHaveBeenCalledOnce();
		expect(cancelSub.handler).not.toHaveBeenCalled();
	});

	it("does not dispatch a denied reset", async () => {
		const { run, ctx, handler, confirm } = await register("health", (menu) => press(menu, down, enter));
		confirm.mockResolvedValue(false);
		await run("", ctx);
		expect(confirm).toHaveBeenCalledWith(
			"Reset provider health",
			expect.stringContaining("Mark all available providers healthy"),
		);
		expect(handler).not.toHaveBeenCalled();
	});

	it("keeps status visible in a submenu and fits narrow terminal widths", async () => {
		const { run, ctx, status } = await register("budget", (menu) => {
			press(menu, ..."token", right);
			const lines = menu.render(80).map(plain);
			expect(lines[0]).toContain("/budget / Session token limit");
			expect(lines.slice(1, 3)).toEqual(["  Session: $1.25 / Unlimited", "  Tokens: 120 / 500"]);
			for (const width of [1, 8, 20, 32]) {
				for (const line of menu.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
			press(menu, esc, esc);
		});
		await run("  ", ctx);
		expect(status).toHaveBeenCalledExactlyOnceWith("budget", ctx);
	});

	it("dispatches an empty argument rather than treating it as cancellation", async () => {
		const { run, ctx, handler } = await register("budget", (menu) => press(menu, enter));
		await run("  ", ctx);
		expect(handler).toHaveBeenCalledExactlyOnceWith("", ctx);
	});

	it.each([
		["budget", "  tokens 500 ", "tui", true],
		["budget", "", "rpc", true],
		["budget", "", "tui", false],
		["unlisted", "", "tui", true],
	] as const)("passes /%s %j through unchanged in %s (hasUI: %s)", async (name, args, mode, hasUI) => {
		const { run, ctx, handler, status, custom } = await register(name);
		ctx.mode = mode;
		ctx.hasUI = hasUI;
		await run(args, ctx);
		expect(handler).toHaveBeenCalledExactlyOnceWith(args, ctx);
		expect(status).not.toHaveBeenCalled();
		expect(custom).not.toHaveBeenCalled();
	});
});
