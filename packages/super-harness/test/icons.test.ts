import { stripVTControlCharacters as plain } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, SelectList } from "@earendil-works/pi-tui";
import { afterEach, expect, it, vi } from "vitest";
import { withLyraCommandMenu } from "../src/command-menu.ts";
import { iconPrefix, resolveIconMode } from "../src/icons.ts";
import { InvocationDisplay, invocationTitle } from "../src/invocation-display.ts";

afterEach(() => vi.unstubAllEnvs());

it("defaults to Auto and uses conservative terminal hints", () => {
	for (const TERM_PROGRAM of ["WezTerm", "ghostty"]) {
		const env = { TERM_PROGRAM };
		expect(resolveIconMode(env, true)).toBe("nerd");
		expect(resolveIconMode({ ...env, LYRA_ICONS: "auto" }, true)).toBe("nerd");
		expect(resolveIconMode({ ...env, LYRA_ICONS: "unicode" }, true)).toBe("unicode");
		expect(resolveIconMode({ ...env, TMUX: "server" }, true)).toBe("unicode");
		expect(resolveIconMode(env, false)).toBe("unicode");
	}
	expect(resolveIconMode({}, true)).toBe("unicode");
	vi.stubEnv("LYRA_ICONS", "off");
	expect(iconPrefix("completed", "✓ ")).toBe("");
});

it("keeps Unicode defaults and suppresses private-use glyphs on dumb terminals", () => {
	vi.stubEnv("LYRA_ICONS", undefined);
	vi.stubEnv("TERM_PROGRAM", "unknown");
	expect(iconPrefix("completed", "✓ ")).toBe("✓ ");
	vi.stubEnv("LYRA_ICONS", "nerd");
	vi.stubEnv("TERM", "dumb");
	expect(iconPrefix("read")).toBe("");
});

it("decorates headings and tool results without changing inserted commands", async () => {
	vi.stubEnv("TERM", "xterm-256color");
	vi.stubEnv("LYRA_ICONS", "nerd");
	const provider = withLyraCommandMenu(new CombinedAutocompleteProvider([{ name: "model" }], process.cwd()));
	const result = await provider.getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });
	if (!result) throw new Error("Expected a command");
	const identity = (text: string) => text;
	const list = new SelectList(result.items, 10, {
		selectedPrefix: identity,
		selectedText: identity,
		description: identity,
		scrollInfo: identity,
		noMatch: identity,
	});
	expect(list.render(80)[0]).toContain("\u{f048d} Models & Providers");
	expect(result.items[0].value).toBe("model");
	const theme = { getColorMode: () => "truecolor" } as Theme;
	expect(plain(invocationTitle(theme, "parallel", 2))).toContain("\u{f06a9} INVOKE-HARNESS");
	const display = new InvocationDisplay();
	const call = { id: "1", harnessId: "reviewer", tool: "read" };
	display.record({ ...call, kind: "start", args: {} });
	display.record({ ...call, kind: "end", isError: false, result: null });
	const line = plain(display.render(theme, false, true));
	expect(line).toContain("\u{f0219} READ");
	expect(line).toContain("\u{f012c} DONE");
});
