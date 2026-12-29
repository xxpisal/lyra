// Nerd Font glyphs for Lyra's interactive menus and execution log.
import { getAppearance } from "./appearance.ts";

const icons = new Map<string, string>();
for (const [glyph, names] of [
	["\u{f018d}", ["session", "bash", "terminal"]],
	["\u{f048d}", ["models & providers", "providers", "accounts", "fallback", "health", "model"]],
	["\u{f06a9}", ["agents & workflows", "agents", "harness", "agy", "parallel", "promote"]],
	["\u{f024b}", ["workspace", "workspaces", "ls"]],
	["\u{f035b}", ["memory & intelligence", "memory", "insights", "lessons", "evaluate", "improve"]],
	["\u{f0483}", ["security & recovery", "security", "trust", "audit"]],
	["\u{f0493}", ["settings & utilities", "settings"]],
	["\u{f03d7}", ["extensions"]],
	["\u{f0219}", ["read"]],
	["\u{f03eb}", ["edit"]],
	["\u{f0193}", ["write"]],
	["\u{f0349}", ["grep", "find", "search"]],
	["\u{f04c5}", ["performance", "budget", "usage", "benchmark"]],
	["\u{f006f}", ["recovery"]],
	["\u{f012c}", ["completed"]],
	["\u{f0156}", ["failed"]],
] as const) {
	for (const name of names) icons.set(name, glyph);
}

// Font coverage isn't queryable. Only trust direct terminals with bundled symbol fallbacks.
export function resolveIconMode(env: NodeJS.ProcessEnv, isTTY: boolean): "nerd" | "unicode" | "off" {
	const mode = env.LYRA_ICONS ?? getAppearance().icons;
	if (mode === "off") return "off";
	if (env.TERM === "dumb") return "unicode";
	if (mode === "nerd") return "nerd";
	if (mode !== "auto" || !isTTY || env.TMUX || env.STY || /^(tmux|screen)/.test(env.TERM ?? "")) return "unicode";
	const program = env.TERM_PROGRAM?.toLowerCase();
	return program === "ghostty" || program === "wezterm" ? "nerd" : "unicode";
}

export function iconPrefix(name: string, fallback = ""): string {
	const mode = resolveIconMode(process.env, process.stdout.isTTY);
	if (mode === "off") return "";
	if (mode === "unicode") return fallback;
	const glyph = icons.get(name.toLowerCase());
	return glyph ? `${glyph} ` : fallback;
}
