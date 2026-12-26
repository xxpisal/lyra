import { homedir } from "node:os";
import { keyText, type Theme } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, rgbColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { SubHarnessUsage } from "./types.ts";

export const LYRA_VERSION = "1.0.1";

const RESET = "\x1b[0m";
const ITALIC = "\x1b[3m";
const ITALIC_OFF = "\x1b[23m";

// Pure text ANSI Shadow banner for "LYRA" with a gentle ~14-degree slant (zero image/background box).
const LYRA_ANSI_SHADOW_BANNER: readonly string[] = [
	"  ██╗     ██╗   ██╗██████╗  █████╗ ",
	"  ██║     ╚██╗ ██╔╝██╔══██╗██╔══██╗",
	" ██║      ╚████╔╝ ██████╔╝███████║",
	" ██║       ╚██╔╝  ██╔══██╗██╔══██║",
	"███████╗   ██║   ██║  ██║██║  ██║",
	"╚══════╝   ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝",
];

// Neon pink block fill + muted rose-magenta shadow outline.
const BLOCK_PINK = rgbColor(255, 77, 148);
const SHADOW_ROSE = rgbColor(166, 58, 114);

export interface LyraHeaderState {
	harnessCount: number;
	pinnedHarnessId?: string;
	activeHarnessLabel?: string;
	usage: SubHarnessUsage;
	cwd: string;
	tokenBudget?: number;
}

export interface LyraFooterState {
	pinnedHarnessId?: string;
	activeHarnessLabel?: string;
	usage: SubHarnessUsage;
	cwd: string;
	gitBranch?: string | null;
	modelId?: string;
	thinkingLevel?: string;
}

function colorizeAnsiShadowLine(line: string, theme: Theme): string {
	const mode = theme.getColorMode();
	const blockAnsi = foregroundAnsi(BLOCK_PINK, mode);
	const shadowAnsi = foregroundAnsi(SHADOW_ROSE, mode);
	let out = "";
	for (const ch of line) {
		if (ch === " ") {
			out += " ";
		} else if (ch === "█") {
			out += `${blockAnsi}${ch}`;
		} else {
			out += `${shadowAnsi}${ch}`;
		}
	}
	return `${out}${RESET}`;
}

function formatCwd(cwd: string): string {
	const home = homedir();
	if (home && cwd.startsWith(home)) {
		return `~${cwd.slice(home.length) || ""}`;
	}
	return cwd;
}

/** Build the pure-text welcome header for Lyra. */
export function renderLyraHeaderLines(theme: Theme, width: number, state: LyraHeaderState): string[] {
	const totalPrompt = state.usage.input + state.usage.cacheRead;
	const cachePct = totalPrompt > 0 ? Math.round((state.usage.cacheRead / totalPrompt) * 100) : 0;

	const routerPill = state.activeHarnessLabel
		? theme.fg("warning", `[⠋ ${state.activeHarnessLabel}]`)
		: state.pinnedHarnessId
			? theme.fg("accent", `[● pinned:${state.pinnedHarnessId}]`)
			: theme.fg("success", "[● auto router]");

	const badgeRow = [
		routerPill,
		theme.fg("muted", `[${state.harnessCount} harnesses]`),
		theme.fg("muted", "[block_destructive · fit 12k]"),
		theme.fg("dim", `[${keyText("app.tools.expand")} details]`),
	].join(" ");

	const rows: string[] = [
		...LYRA_ANSI_SHADOW_BANNER.map((line) => colorizeAnsiShadowLine(line, theme)),
		`${ITALIC}${theme.bold(theme.fg("text", "Lyra"))} ${theme.fg("muted", `v${LYRA_VERSION}`)} ${theme.fg("dim", "·")} ${theme.fg("muted", "by Pisal HENG")}${ITALIC_OFF}`,
		`${ITALIC}${theme.fg("dim", "Super Harness router · coding, research, verify, browser, general + on-demand")}${ITALIC_OFF}`,
		badgeRow,
	];

	if (state.usage.totalTokens > 0) {
		rows.push(
			theme.fg(
				"dim",
				`session: ${state.usage.totalTokens} tokens · ${cachePct}% cached · $${state.usage.cost.toFixed(4)}`,
			),
		);
	}

	const rawLines = ["", ...rows.map((row) => ` ${row}`)];
	return width > 0 ? rawLines.map((line) => truncateToWidth(line, width)) : rawLines;
}

/** Build the single-line Editorial Ribbon footer for Lyra. */
export function renderLyraFooterLine(theme: Theme, width: number, state: LyraFooterState): string {
	const totalPrompt = state.usage.input + state.usage.cacheRead;
	const cachePct = totalPrompt > 0 ? Math.round((state.usage.cacheRead / totalPrompt) * 100) : 0;

	const statusBadge = state.activeHarnessLabel
		? theme.fg("warning", `[lyra -> ${state.activeHarnessLabel}]`)
		: state.pinnedHarnessId
			? theme.fg("accent", `[lyra:${state.pinnedHarnessId}]`)
			: theme.fg("accent", "[lyra:auto]");

	const branchPart = state.gitBranch ? ` (${state.gitBranch})` : "";
	const left = ` ${theme.bold(statusBadge)} ${theme.fg("dim", "│")} ${theme.fg("muted", `${formatCwd(state.cwd)}${branchPart}`)} ${theme.fg("dim", "│")} ${theme.fg("muted", `$${state.usage.cost.toFixed(3)} · ${cachePct}% cache`)}`;

	const modelParts: string[] = [];
	if (state.modelId) modelParts.push(state.modelId);
	if (state.thinkingLevel && state.thinkingLevel !== "off") modelParts.push(state.thinkingLevel);
	const right = modelParts.length > 0 ? `${theme.fg("muted", modelParts.join(" · "))} ` : "";

	if (width <= 0) return `${left}  ${right}`.trimEnd();

	const leftW = visibleWidth(left);
	const rightW = visibleWidth(right);
	if (leftW + rightW + 2 <= width) {
		return `${left}${" ".repeat(width - leftW - rightW)}${right}`;
	}
	return truncateToWidth(left, width);
}
