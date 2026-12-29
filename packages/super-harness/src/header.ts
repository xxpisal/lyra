import { homedir } from "node:os";
import { keyText, type Theme } from "@earendil-works/pi-coding-agent";
import { parseColor, styleText, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getAppearance } from "./appearance.ts";
import { formatFactoryMonthReadout } from "./ledger.ts";
import type { SubHarnessUsage } from "./types.ts";

export const LYRA_VERSION = "1.1.2";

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

// Each row shares the same left edge so the stepped strokes stay aligned.
const LYRA_WORDMARK = [
	"██╗  ██╗   ██╗██████╗  █████╗",
	"██║  ╚██╗ ██╔╝██╔══██╗██╔══██╗",
	"██║   ╚████╔╝ ██████╔╝███████║",
	"██║    ╚██╔╝  ██╔══██╗██╔══██║",
	"███████╗██║   ██║  ██║██║  ██║",
	"╚══════╝╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝",
];
const COMPACT_WORDMARK = ["█  ▀▄ ▄▀ █▀▀▄ ▄▀█", "█   ▀█▀  █▀▀  █▀█", "▀▀▀  █   ▀ ▀  ▀ ▀"];
const SIGNATURE_CYAN = parseColor("#67d4e8");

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

/** Centered idle wordmark for the empty startup canvas. */
export function renderLyraIdleLogoLines(
	theme: Theme,
	width: number,
	subtitle: string,
	updateNotice?: string,
): string[] {
	const { welcome } = getAppearance();
	if (welcome === "off") return [];
	const variants = welcome === "minimal" ? [["LYRA"]] : [LYRA_WORDMARK, COMPACT_WORDMARK, ["LYRA"]];
	const art = variants.find((lines) => width <= 0 || lines.every((line) => visibleWidth(line) <= width)) ?? ["LYRA"];
	const padding = " ".repeat(Math.max(0, Math.floor((width - Math.max(...art.map(visibleWidth))) / 2)));
	const themed = theme.name?.startsWith("lyra-");
	const rows = art.map(
		(line) =>
			padding + (themed ? theme.fg("accent", line) : styleText(line, { fg: SIGNATURE_CYAN }, theme.getColorMode())),
	);
	if (art.length > 1) rows.push("");
	if (art === LYRA_WORDMARK) {
		rows.push(centerLine(theme.fg("muted", "Personal AI Engineering Agent"), width));
		rows.push(
			centerLine(
				themed
					? theme.fg("text", "Created by Pisal HENG")
					: styleText("Created by Pisal HENG", { fg: parseColor("#ffffff") }, theme.getColorMode()),
				width,
			),
		);
	}
	rows.push(centerLine(theme.fg("dim", subtitle), width));
	if (updateNotice) rows.push(centerLine(theme.fg("dim", updateNotice), width));
	return width > 0 ? rows.map((line) => truncateToWidth(line, width)) : rows;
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
		`${keyText("app.thinking.cycle").toUpperCase()}:MODE`,
		`${keyText("app.interrupt").toUpperCase()}:CANCEL`,
		`${keyText("app.tools.expand").toUpperCase()}:SHORTCUTS`,
	].join("   ");
	const line = theme.fg("dim", `  ${hints}`);
	return [width > 0 ? truncateToWidth(line, width) : line];
}

/** Build a single-line footer string for Lyra. */
export function renderLyraFooterLine(theme: Theme, width: number, state: LyraFooterState): string {
	return renderLyraFooterLines(theme, width, state)[0] ?? "";
}
