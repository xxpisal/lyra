import { homedir } from "node:os";
import { keyText, type Theme } from "@earendil-works/pi-coding-agent";
import { parseColor, styleText, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getAppearance } from "./appearance.ts";
import { resolveIconMode } from "./icons.ts";
import { formatFactoryMonthReadout } from "./ledger.ts";
import type { SubHarnessUsage } from "./types.ts";

export const LYRA_VERSION = "1.3.0";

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
// Pinwheel #13 sampled into Braille cells, inset one row from each edge of the wordmark.
const PINWHEEL = ["  ⢀⣤⠤⠤⠄", "⢀ ⢿⢁⡀⢦⣄", "⠈⢦⣀⣈⡅ ⡿", "  ⠉⠉ ⠜⠁"];
const PINWHEEL_WIDTH = visibleWidth(PINWHEEL[0]) + 2;
const SIGNATURE_MINT = parseColor("#a3ffdf");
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
	const artWidth = Math.max(...art.map(visibleWidth));
	const showPinwheel =
		art === LYRA_WORDMARK &&
		width >= artWidth + PINWHEEL_WIDTH &&
		process.env.TERM !== "dumb" &&
		resolveIconMode(process.env, process.stdout.isTTY) !== "off";
	const logoWidth = artWidth + (showPinwheel ? PINWHEEL_WIDTH : 0);
	const padding = " ".repeat(Math.max(0, Math.floor((width - logoWidth) / 2)));
	const themed = theme.name?.startsWith("lyra-");
	const rows = art.map((line, index) => {
		const text = themed ? theme.fg("accent", line) : styleText(line, { fg: SIGNATURE_CYAN }, theme.getColorMode());
		if (!showPinwheel) return padding + text;
		const blade = PINWHEEL[index - 1];
		const mark = blade
			? `${styleText(blade, { fg: index <= 2 ? SIGNATURE_MINT : SIGNATURE_CYAN }, theme.getColorMode())}  `
			: " ".repeat(PINWHEEL_WIDTH);
		return padding + mark + text;
	});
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

/** One-line inline-hairline header: cwd on the left, dim hairline bridge, context and spend on the right. */
export function renderLyraHeaderLines(theme: Theme, width: number, state: LyraHeaderState): string[] {
	const left = theme.fg("muted", `  ${formatCwd(state.cwd)}`);
	const parts = [contextReadout(state), state.monthReadout ?? formatFactoryMonthReadout()].filter(
		(part): part is string => Boolean(part),
	);
	const right = parts.length > 0 ? theme.fg("dim", `${parts.join(" · ")}  `) : "";
	if (width <= 0) return [alignRow(left, right, width)];
	const leftW = visibleWidth(left);
	const rightW = visibleWidth(right);
	if (right && leftW + rightW + 4 <= width) {
		const rule = theme.fg("dim", "─".repeat(width - leftW - rightW - 2));
		return [`${left} ${rule} ${right}`];
	}
	if (!right && leftW + 4 <= width) {
		const rule = theme.fg("dim", "─".repeat(width - leftW - 3));
		return [`${left} ${rule}  `];
	}
	return [truncateToWidth(alignRow(left, right, width), width)];
}

/** One-line shortcut strip under the prompt. */
export function renderLyraFooterLines(theme: Theme, width: number, state: LyraFooterState): string[] {
	const hints = [
		"SHIFT+TAB:MODE",
		"ALT+T:THINKING",
		`${keyText("app.interrupt").toUpperCase()}:CANCEL`,
		`${keyText("app.model.select").toUpperCase()}:MODEL`,
		"F1:SHORTCUTS",
	].join("   ");
	const left = theme.fg("dim", `  ${hints}`);
	const right =
		typeof state.contextPercent === "number" && Number.isFinite(state.contextPercent)
			? theme.fg("dim", `${Math.round(state.contextPercent)}% CTX  `)
			: "";
	const line = right ? alignRow(left, right, width) : left;
	return [width > 0 ? truncateToWidth(line, width) : line];
}

/** Build a single-line footer string for Lyra. */
export function renderLyraFooterLine(theme: Theme, width: number, state: LyraFooterState): string {
	return renderLyraFooterLines(theme, width, state)[0] ?? "";
}
