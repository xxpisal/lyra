import { homedir } from "node:os";
import { keyText, type Theme } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, rgbColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { SubHarnessUsage } from "./types.ts";

export const LYRA_VERSION = "1.0.5";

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

// Neon pink block fill + soft highlight + muted rose-magenta shadow outline.
const BLOCK_PINK = rgbColor(255, 77, 148);
const BLOCK_PINK_SOFT = rgbColor(255, 133, 184);
const BLOCK_DIM = rgbColor(73, 82, 102);
const SHADOW_ROSE = rgbColor(166, 58, 114);
const BRACKET_AMBER = rgbColor(246, 193, 119);
const BRACKET_GREEN = rgbColor(110, 231, 183);

// 4-frame Lyra constellation twinkle (each 3 cols, fixed width — zero jitter).
const LYRA_STAR_FRAMES: readonly [
	readonly [string, "pink" | "soft" | "dim"],
	readonly [string, "pink" | "soft" | "dim"],
	readonly [string, "pink" | "soft" | "dim"],
][] = [
	[
		["✦", "pink"],
		["·", "dim"],
		["✧", "soft"],
	],
	[
		["✧", "soft"],
		["✦", "pink"],
		["·", "dim"],
	],
	[
		["·", "dim"],
		["✧", "soft"],
		["✦", "pink"],
	],
	[
		["✧", "soft"],
		["·", "dim"],
		["✦", "pink"],
	],
];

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
	/** Number of modified/untracked files in git working tree (shows `!N` and amber branch pill). */
	gitDirtyCount?: number;
	modelId?: string;
	thinkingLevel?: string;
	/** Estimated context window fill percentage (0-100), if known. */
	contextPercent?: number | null;
	/** True when running on an automatic failover model after a provider rate-limit or quota error. */
	usingFallback?: boolean;
	/** True while the agent or a sub-harness is actively executing. */
	isWorking?: boolean;
	/** Live activity description shown next to the pink block meter (e.g. `coding › edit src/cli.ts`). */
	activityText?: string;
	/** Elapsed milliseconds since the current run started. */
	elapsedMs?: number;
	/** Optional 1-based step index when executing a chain or parallel batch. */
	stepIndex?: number;
	/** Optional total step count when executing a chain or parallel batch. */
	stepTotal?: number;
	/** Monotonic animation tick for the traveling shimmer highlight. */
	tick?: number;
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

function formatFolderParts(cwd: string): { prefix: string; base: string } {
	const formatted = formatCwd(cwd);
	const lastSlash = formatted.lastIndexOf("/");
	if (lastSlash === -1 || lastSlash === formatted.length - 1) {
		return { prefix: "", base: formatted };
	}
	return {
		prefix: formatted.slice(0, lastSlash + 1),
		base: formatted.slice(lastSlash + 1),
	};
}

function alignFooterRow(left: string, right: string, width: number): string {
	if (width <= 0) return `${left}  ${right}`.trimEnd();
	const leftW = visibleWidth(left);
	const rightW = visibleWidth(right);
	if (leftW + rightW + 2 <= width) {
		return `${left}${" ".repeat(width - leftW - rightW)}${right}`;
	}
	return truncateToWidth(left, width);
}

function computeWorkingPercent(state: LyraFooterState): number {
	const elapsedSec = Math.max(0, (state.elapsedMs ?? 0) / 1000);
	if (state.stepTotal && state.stepTotal > 0 && state.stepIndex && state.stepIndex > 0) {
		const stepBase = ((state.stepIndex - 1) / state.stepTotal) * 100;
		const stepSpan = 100 / state.stepTotal;
		const within = stepSpan * (1 - Math.exp(-elapsedSec / 6));
		return Math.min(99, Math.max(5, Math.round(stepBase + within)));
	}
	return Math.min(96, Math.round(12 + 84 * (1 - Math.exp(-elapsedSec / 12))));
}

function parseWorkingActivity(state: LyraFooterState): { actor: string; detail: string } {
	const raw = state.activityText || state.activeHarnessLabel || "lyra › working";
	const sep = raw.indexOf("›");
	if (sep !== -1) {
		return {
			actor: raw.slice(0, sep).trim() || "lyra",
			detail: raw.slice(sep + 1).trim(),
		};
	}
	const colon = raw.indexOf(":");
	if (colon !== -1) {
		return {
			actor: raw.slice(0, colon).trim() || "lyra",
			detail: raw.slice(colon + 1).trim(),
		};
	}
	return { actor: raw.trim() || "lyra", detail: "" };
}

function renderBracketSegment(theme: Theme, content: string): string {
	return `${theme.fg("dim", "[")}${content}${theme.fg("dim", "]")}`;
}

function renderMicroPinkBlocks(theme: Theme, pct: number, barWidth: number, sweepTick: number): string {
	const mode = theme.getColorMode();
	const pinkAnsi = foregroundAnsi(BLOCK_PINK, mode);
	const softAnsi = foregroundAnsi(BLOCK_PINK_SOFT, mode);
	const dimAnsi = foregroundAnsi(BLOCK_DIM, mode);
	const filled = Math.round((Math.max(0, Math.min(100, pct)) / 100) * barWidth);
	const sweepPos = filled > 0 ? sweepTick % filled : -1;

	let out = "";
	for (let i = 0; i < barWidth; i++) {
		if (i < filled) {
			out += `${i === sweepPos ? softAnsi : pinkAnsi}■`;
		} else {
			out += `${dimAnsi}▪`;
		}
	}
	return `${out}${RESET}`;
}

function renderLyraConstellation(theme: Theme, tick: number): string {
	const mode = theme.getColorMode();
	const pinkAnsi = foregroundAnsi(BLOCK_PINK, mode);
	const softAnsi = foregroundAnsi(BLOCK_PINK_SOFT, mode);
	const dimAnsi = foregroundAnsi(BLOCK_DIM, mode);
	const frame = LYRA_STAR_FRAMES[tick % LYRA_STAR_FRAMES.length];
	const stars = frame
		.map(([ch, tone]) => `${tone === "pink" ? pinkAnsi : tone === "soft" ? softAnsi : dimAnsi}${ch}`)
		.join("");
	return `${stars}${RESET}`;
}

/** Build the 1-line Style 10 + I1 footer (working: pink block meter; idle: twinkling Lyra constellation). */
export function renderLyraFooterLines(theme: Theme, width: number, state: LyraFooterState): string[] {
	const mode = theme.getColorMode();
	const pinkAnsi = foregroundAnsi(BLOCK_PINK, mode);
	const greenAnsi = foregroundAnsi(BRACKET_GREEN, mode);
	const amberAnsi = foregroundAnsi(BRACKET_AMBER, mode);

	const { base } = formatFolderParts(state.cwd);
	const folderSeg = renderBracketSegment(theme, theme.bold(theme.fg("text", base)));

	const branchSeg = state.gitBranch
		? renderBracketSegment(
				theme,
				(state.gitDirtyCount ?? 0) > 0
					? `${amberAnsi}${state.gitBranch} !${state.gitDirtyCount}${RESET}`
					: `${greenAnsi}${state.gitBranch}${RESET}`,
			)
		: "";

	const totalPrompt = state.usage.input + state.usage.cacheRead;
	const cachePct = totalPrompt > 0 ? Math.round((state.usage.cacheRead / totalPrompt) * 100) : 0;
	const modelSeg = state.modelId
		? renderBracketSegment(
				theme,
				state.usingFallback
					? `${theme.fg("text", state.modelId)} ${amberAnsi}↻${RESET}`
					: theme.fg("text", state.modelId),
			)
		: "";

	if (state.isWorking) {
		const pct = computeWorkingPercent(state);
		const { actor, detail } = parseWorkingActivity(state);
		const blocks = renderMicroPinkBlocks(theme, pct, 6, state.tick ?? 0);
		const meterSeg = renderBracketSegment(theme, `${blocks} ${pinkAnsi}${theme.bold(`${pct}%`)}${RESET}`);
		const stepSuffix =
			state.stepTotal && state.stepTotal > 1 && state.stepIndex ? ` (${state.stepIndex}/${state.stepTotal})` : "";
		const verb = detail ? detail.split(" ")[0] : "";
		const actionText = verb ? `${actor}:${verb}` : actor;
		const actionSeg = renderBracketSegment(theme, `${theme.fg("text", actionText)}${theme.fg("dim", stepSuffix)}`);

		const leftParts = [meterSeg, actionSeg, folderSeg, ...(branchSeg ? [branchSeg] : [])];
		const elapsedSec = Math.max(0, (state.elapsedMs ?? 0) / 1000).toFixed(1);
		const timeSeg = renderBracketSegment(theme, theme.fg("muted", `${elapsedSec}s`));
		const rightParts = [timeSeg, ...(modelSeg ? [modelSeg] : [])];
		return [alignFooterRow(` ${leftParts.join(" ")}`, `${rightParts.join(" ")} `, width)];
	}

	const stars = renderLyraConstellation(theme, state.tick ?? 0);
	const lyraLabel = state.pinnedHarnessId
		? `${pinkAnsi}${theme.bold(`lyra:${state.pinnedHarnessId}`)}${RESET}`
		: theme.bold(theme.fg("text", "lyra"));
	const statusSeg = renderBracketSegment(theme, `${stars} ${lyraLabel}`);
	const leftParts = [statusSeg, folderSeg, ...(branchSeg ? [branchSeg] : [])];

	const telemetryParts: string[] = [];
	if (typeof state.contextPercent === "number" && Number.isFinite(state.contextPercent) && state.contextPercent > 0) {
		const ctxRounded = Math.round(state.contextPercent);
		const ctxColor = ctxRounded >= 85 ? pinkAnsi : ctxRounded >= 65 ? amberAnsi : "";
		telemetryParts.push(ctxColor ? `${ctxColor}${ctxRounded}%${RESET}` : theme.fg("muted", `${ctxRounded}%`));
	}
	if (state.usage.cost > 0) {
		telemetryParts.push(theme.fg("muted", `$${state.usage.cost.toFixed(2)}`));
	} else if (cachePct > 0) {
		telemetryParts.push(theme.fg("muted", `${cachePct}%`));
	}
	const telemetrySeg =
		telemetryParts.length > 0 ? renderBracketSegment(theme, telemetryParts.join(theme.fg("dim", " · "))) : "";

	const rightParts = [...(telemetrySeg ? [telemetrySeg] : []), ...(modelSeg ? [modelSeg] : [])];
	return [alignFooterRow(` ${leftParts.join(" ")}`, `${rightParts.join(" ")} `, width)];
}

/** Build a single-line footer string for Lyra. */
export function renderLyraFooterLine(theme: Theme, width: number, state: LyraFooterState): string {
	return renderLyraFooterLines(theme, width, state)[0] ?? "";
}
