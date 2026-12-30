import { homedir } from "node:os";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { parseColor, styleText, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getAppearance } from "./appearance.ts";
import { resolveIconMode } from "./icons.ts";
import { formatFactoryMonthReadout } from "./ledger.ts";
import { formatShortModelName, formatShortThinkingLevel } from "./prompt-editor.ts";
import type { SubHarnessUsage } from "./types.ts";

export const LYRA_VERSION = "1.5.1";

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

// Official 3-blade Lyra Pinwheel SVG rasterized at 34x14 Braille subpixels.
const XL_BRAILLE_PINWHEEL = [
	"⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣀⣀⣤⣤⣤⣤⣤⣤⣄⣀⡀⠀⠀⠀⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣠⣴⣿⣿⣿⣿⣿⠿⠟⠛⠛⠛⠛⠛⠛⠒⠂⠄⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⣼⣿⣿⣿⡿⠛⠉⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⠀⠀⠀⠀⠀⢸⣿⣿⣿⠏⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⡄⠀⠀⠀⠀⠀⢸⣿⣿⡏⠀⠀⠀⠀⠀⠤⠶⣶⣿⣿⣷⣶⣄⡀⠀⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⢻⡀⠀⠀⠀⠀⠀⠻⣿⡇⠀⠀⠀⣰⣆⠀⠀⠀⠈⠻⣿⣿⣿⣷⡄⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠘⣿⡄⠀⠀⠀⠀⠀⠙⠿⡀⠰⢾⣿⣿⡷⠆⠀⠀⠀⠈⣿⣿⣿⣿⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⢹⣿⣦⡀⠀⠀⠀⠀⠀⠈⠀⠀⠹⠏⠀⢠⠀⠀⠀⠀⢸⣿⣿⣿⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⠀⠻⣿⣿⣦⣀⠀⠀⠀⠀⠀⠀⠀⠀⣰⡇⠀⠀⠀⠀⢸⣿⣿⣿⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⠀⠀⠙⢿⣿⣿⣿⣶⣤⣤⣤⣤⣶⣿⡿⠁⠀⠀⠀⠀⢸⣿⣿⠇⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⠀⠀⠀⠀⠙⢿⣿⣿⣿⣿⣿⣿⣿⠟⠁⠀⠀⠀⠀⢀⣿⣿⠋⠀⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠈⠉⠛⠛⠛⠉⠀⠀⠀⠀⠀⠀⢀⣾⡿⠁⠀⠀⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢠⡾⠋⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀",
	"⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⢀⠔⠉⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀⠀",
];
const COMPACT_WORDMARK = ["█   ▀▄ ▄▀ █▀▀▄ ▄▀█", "█    ▀█▀  █▀▀▄ █▀█", "▀▀▀   █   ▀  ▀ ▀ ▀"];
const PINWHEEL_WIDTH = visibleWidth(XL_BRAILLE_PINWHEEL[0]);
const SIGNATURE_CYAN = parseColor("#67d4e8");

function pinwheelGradientColor(rowIndex: number, totalRows: number): string {
	const t = totalRows > 1 ? rowIndex / (totalRows - 1) : 0;
	const r = Math.round(0xa3 + (0x00 - 0xa3) * t);
	const g = Math.round(0xff + (0x9a - 0xff) * t);
	const b = Math.round(0xdf + (0xb8 - 0xdf) * t);
	return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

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

/** Centered idle hero: XL Braille Pinwheel above compact block LYRA wordmark. */
export function renderLyraIdleLogoLines(
	theme: Theme,
	width: number,
	subtitle: string,
	updateNotice?: string,
): string[] {
	const { welcome } = getAppearance();
	if (welcome === "off") return [];
	if (welcome === "minimal") {
		const minimal = [
			centerLine(theme.fg("text", "LYRA"), width),
			centerLine(theme.fg("dim", subtitle), width),
			...(updateNotice ? [centerLine(theme.fg("dim", updateNotice), width)] : []),
		];
		return width > 0 ? minimal.map((line) => truncateToWidth(line, width)) : minimal;
	}

	const colorMode = theme.getColorMode();
	const iconsEnabled = process.env.TERM !== "dumb" && resolveIconMode(process.env, process.stdout.isTTY) !== "off";
	const showPinwheel = iconsEnabled && (width <= 0 || width >= PINWHEEL_WIDTH);
	const wordmark = width <= 0 || width >= visibleWidth(COMPACT_WORDMARK[0]) ? COMPACT_WORDMARK : ["LYRA"];

	const rows: string[] = [];
	if (showPinwheel) {
		for (let i = 0; i < XL_BRAILLE_PINWHEEL.length; i++) {
			const color = parseColor(pinwheelGradientColor(i, XL_BRAILLE_PINWHEEL.length));
			const styled = styleText(XL_BRAILLE_PINWHEEL[i], { fg: color }, colorMode);
			rows.push(centerLine(styled, width));
		}
		rows.push("");
	}

	for (const line of wordmark) {
		rows.push(centerLine(styleText(line, { fg: SIGNATURE_CYAN }, colorMode), width));
	}

	if (wordmark === COMPACT_WORDMARK) {
		rows.push("");
		rows.push(centerLine(theme.fg("muted", "PERSONAL AI ENGINEERING AGENT"), width));
		rows.push(centerLine(theme.fg("muted", "CREATED BY PISAL HENG"), width));
	}
	rows.push(centerLine(theme.fg("dim", subtitle.toUpperCase()), width));
	if (updateNotice) rows.push(centerLine(theme.fg("dim", updateNotice.toUpperCase()), width));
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

/** One-line minimal footer strip under the prompt: F1:SHORTCUTS on left, underlined short model + thinking on right. */
export function renderLyraFooterLines(theme: Theme, width: number, state: LyraFooterState): string[] {
	const baseLeft = theme.fg("dim", "  F1:SHORTCUTS");
	const left = state.pinnedHarnessId
		? `${baseLeft}  ${theme.fg("accent", state.pinnedHarnessId.toUpperCase())}`
		: baseLeft;
	let right = "";
	if (state.modelId?.trim()) {
		const model = formatShortModelName(state.modelId);
		const underlinedModel = theme.fg("muted", styleText(model, { underline: true }, theme.getColorMode()));
		const rawThinking = state.thinkingLevel?.trim() ?? "";
		const thinking = rawThinking && rawThinking.toLowerCase() !== "off" ? formatShortThinkingLevel(rawThinking) : "";
		right = thinking ? `${underlinedModel} ${theme.fg("muted", thinking)}  ` : `${underlinedModel}  `;
	}
	const line = right ? alignRow(left, right, width) : left;
	return [width > 0 ? truncateToWidth(line, width) : line];
}

/** Build a single-line footer string for Lyra. */
export function renderLyraFooterLine(theme: Theme, width: number, state: LyraFooterState): string {
	return renderLyraFooterLines(theme, width, state)[0] ?? "";
}
