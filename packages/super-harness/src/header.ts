import { homedir } from "node:os";
import { keyText, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatFactoryMonthReadout } from "./ledger.ts";
import type { SubHarnessUsage } from "./types.ts";

export const LYRA_VERSION = "1.0.6";

export interface LyraHeaderState {
	harnessCount: number;
	pinnedHarnessId?: string;
	activeHarnessLabel?: string;
	usage: SubHarnessUsage;
	cwd: string;
	tokenBudget?: number;
	contextTokens?: number | null;
	contextWindow?: number;
	monthReadout?: string;
}

export interface LyraFooterState {
	pinnedHarnessId?: string;
	activeHarnessLabel?: string;
	usage: SubHarnessUsage;
	cwd: string;
	gitBranch?: string | null;
	gitDirtyCount?: number;
	modelId?: string;
	thinkingLevel?: string;
	contextPercent?: number | null;
	usingFallback?: boolean;
	isWorking?: boolean;
	activityText?: string;
	elapsedMs?: number;
	stepIndex?: number;
	stepTotal?: number;
	tick?: number;
}

// Block-letter LYRA wordmark. Fill is off-white; the shadow outline stays muted gray.
const LYRA_WORDMARK: readonly string[] = [
	"██╗     ██╗   ██╗██████╗  █████╗",
	"██║     ╚██╗ ██╔╝██╔══██╗██╔══██╗",
	"██║      ╚████╔╝ ██████╔╝███████║",
	"██║       ╚██╔╝  ██╔══██╗██╔══██║",
	"███████╗   ██║   ██║  ██║██║  ██║",
	"╚══════╝   ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝",
];

const LYRA_WORDMARK_WIDTH = 32;

function formatCwd(cwd: string): string {
	const home = homedir();
	if (home && cwd.startsWith(home)) {
		return `~${cwd.slice(home.length) || ""}`;
	}
	return cwd;
}

function centerLine(line: string, width: number): string {
	if (width <= 0) return line;
	const pad = Math.max(0, Math.floor((width - visibleWidth(line)) / 2));
	return `${" ".repeat(pad)}${line}`;
}

function colorizeWordmarkLine(line: string, theme: Theme): string {
	let out = "";
	let i = 0;
	while (i < line.length) {
		const ch = line[i]!;
		if (ch === " ") {
			let j = i + 1;
			while (j < line.length && line[j] === " ") j++;
			out += line.slice(i, j);
			i = j;
			continue;
		}
		const fill = ch === "█";
		let j = i + 1;
		while (j < line.length && line[j] !== " " && (line[j] === "█") === fill) j++;
		out += theme.fg(fill ? "text" : "muted", line.slice(i, j));
		i = j;
	}
	return out;
}

/** Centered idle wordmark for the empty startup canvas. */
export function renderLyraIdleLogoLines(theme: Theme, width: number, subtitle: string): string[] {
	const rows =
		width > 0 && width < LYRA_WORDMARK_WIDTH
			? [theme.bold(theme.fg("text", "LYRA")), theme.fg("dim", subtitle)]
			: [...LYRA_WORDMARK.map((line) => colorizeWordmarkLine(line, theme)), "", theme.fg("dim", subtitle)];
	return rows.map((line) => {
		const centered = centerLine(line, width);
		return width > 0 ? truncateToWidth(centered, width) : centered;
	});
}

function formatCompactTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10000) return `${(count / 1000).toFixed(1)}K`;
	if (count < 1000000) return `${Math.round(count / 1000)}K`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function alignRow(left: string, right: string, width: number): string {
	if (width <= 0) return `${left}  ${right}`.trimEnd();
	const leftW = visibleWidth(left);
	const rightW = visibleWidth(right);
	if (leftW + rightW + 2 <= width) {
		return `${left}${" ".repeat(width - leftW - rightW)}${right}`;
	}
	return truncateToWidth(left, width);
}

function contextReadout(state: LyraHeaderState): string {
	const window = state.contextWindow ?? 0;
	if (typeof state.contextTokens === "number" && window > 0) {
		return `${formatCompactTokens(state.contextTokens)} / ${formatCompactTokens(window)}`;
	}
	if (state.usage.totalTokens > 0 && window > 0) {
		return `${formatCompactTokens(state.usage.totalTokens)} / ${formatCompactTokens(window)}`;
	}
	if (state.usage.totalTokens > 0) return formatCompactTokens(state.usage.totalTokens);
	return "";
}

/** One-line top status strip: cwd on the left, context and monthly factory spend on the right. */
export function renderLyraHeaderLines(theme: Theme, width: number, state: LyraHeaderState): string[] {
	const left = theme.fg("muted", `  ${formatCwd(state.cwd)}`);
	const parts = [contextReadout(state), state.monthReadout ?? formatFactoryMonthReadout()].filter(
		(part): part is string => Boolean(part),
	);
	const right = parts.length > 0 ? theme.fg("dim", `${parts.join(" · ")}  `) : "";
	const line = alignRow(left, right, width);
	return width > 0 ? [truncateToWidth(line, width)] : [line];
}

/** One-line shortcut strip under the prompt. */
export function renderLyraFooterLines(theme: Theme, width: number, _state: LyraFooterState): string[] {
	const hints = [
		`${keyText("app.thinking.cycle")}:mode`,
		`${keyText("app.interrupt")}:cancel`,
		`${keyText("app.tools.expand")}:shortcuts`,
	].join("   ");
	const line = theme.fg("dim", `  ${hints}`);
	return [width > 0 ? truncateToWidth(line, width) : line];
}

/** Build a single-line footer string for Lyra. */
export function renderLyraFooterLine(theme: Theme, width: number, state: LyraFooterState): string {
	return renderLyraFooterLines(theme, width, state)[0] ?? "";
}
