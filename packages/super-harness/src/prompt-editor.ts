// Prototype 5 rounded composer box: all-uppercase, no autonomy meter, short model + 5-level thinking readout.
import {
	CustomEditor,
	type CustomEditorOptions,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { type EditorTheme, sliceByColumn, type TUI, visibleWidth } from "@earendil-works/pi-tui";

const BOTTOM_MARKER = "\u0000LYRA_BOX_BOTTOM\u0000";
const PLACEHOLDER = "DESCRIBE A TASK OR ASK A QUESTION";

const THINKING_SHORT: Record<string, string> = {
	minimal: "MIN",
	min: "MIN",
	low: "LOW",
	medium: "MED",
	med: "MED",
	high: "HIGH",
	xhigh: "MAX",
	max: "MAX",
	off: "OFF",
};

/** Normalize a raw thinking level string into the compact 5-level uppercase badge (MIN | LOW | MED | HIGH | MAX). */
export function formatShortThinkingLevel(raw: string): string {
	const key = raw.trim().toLowerCase();
	return THINKING_SHORT[key] ?? raw.trim().toUpperCase();
}

/** Extract a short uppercase model name (stripping provider prefix like `openai/` or extra `· provider` suffix). */
export function formatShortModelName(raw: string): string {
	const trimmed = raw.trim();
	const withoutProvider = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
	return withoutProvider.trim().toUpperCase();
}

/** Rounded-box prompt editor (Prototype 5): clean composer with uppercase short model and 5-level thinking readout. */
export class LyraPromptEditor extends CustomEditor {
	private readonly getTheme: () => Theme;
	private readonly editorKeybindings: KeybindingsManager;
	private readonly onModeCycle?: () => void;
	private label = "";
	private modeLabel = "";
	private topHiddenLines = 0;
	private bottomHiddenLines = 0;

	constructor(
		tui: TUI,
		editorTheme: EditorTheme,
		keybindings: KeybindingsManager,
		getTheme: () => Theme,
		options?: CustomEditorOptions & { onModeCycle?: () => void },
	) {
		super(tui, editorTheme, keybindings, { ...options, boxed: false });
		this.getTheme = getTheme;
		this.editorKeybindings = keybindings;
		this.onModeCycle = options?.onModeCycle;
	}

	override handleInput(data: string): void {
		if (
			this.onModeCycle &&
			!this.isShowingAutocomplete() &&
			this.editorKeybindings.matches(data, "app.thinking.cycle")
		) {
			this.onModeCycle();
			return;
		}
		super.handleInput(data);
	}

	override setBottomLabel(label: string): void {
		this.label = label.trim();
		super.setBottomLabel(label);
	}

	/** Set an optional pinned Lyra mode badge (e.g. CODING, RESEARCH); empty hides it. */
	setModeLabel(mode: string | undefined): void {
		this.modeLabel = mode ? mode.trim().toUpperCase() : "";
	}

	protected override renderTopBorder(_width: number, hiddenLineCount: number): string {
		this.topHiddenLines = hiddenLineCount;
		return "";
	}

	protected override renderBottomBorder(_width: number, hiddenLineCount: number): string {
		this.bottomHiddenLines = hiddenLineCount;
		return BOTTOM_MARKER;
	}

	override render(width: number): string[] {
		const theme = this.getTheme();
		if (width < 10) {
			return super.render(width).map((line) => (line === BOTTOM_MARKER ? theme.fg("dim", "─".repeat(width)) : line));
		}

		// Reserve 4 cols for "│ " on the left and " │" on the right.
		const innerWidth = width - 4;
		const base = super.render(innerWidth);
		const bottomIdx = base.indexOf(BOTTOM_MARKER);
		if (bottomIdx === -1) return base;

		const promptLines = base.slice(1, bottomIdx);
		const border = (ch: string) => theme.fg("dim", ch);
		const lines: string[] = [this.renderTopEdge(theme, width)];

		const isEmpty = this.getText().length === 0;
		for (let i = 0; i < promptLines.length; i++) {
			let content = promptLines[i] ?? "";
			if (i === 0 && isEmpty) {
				const trimmed = content.trimEnd();
				const used = visibleWidth(trimmed);
				const avail = innerWidth - used;
				if (avail > 3) {
					const hint =
						visibleWidth(PLACEHOLDER) <= avail ? PLACEHOLDER : sliceByColumn(PLACEHOLDER, 0, avail, true);
					content = `${trimmed}${theme.fg("dim", hint)}`;
				}
			}
			const pad = Math.max(0, innerWidth - visibleWidth(content));
			lines.push(`${border("│")} ${content}${" ".repeat(pad)} ${border("│")}`);
		}

		// Clean breathing row between input text and the bottom control bar.
		lines.push(`${border("│")}${" ".repeat(width - 2)}${border("│")}`);

		// Bottom control row inside the rounded box: "+" (+ optional mode) on left, "SHORT MODEL THINK [↑]" on right.
		lines.push(this.renderControlRow(theme, width, innerWidth));

		lines.push(this.renderBottomEdge(theme, width));

		for (let i = bottomIdx + 1; i < base.length; i++) {
			lines.push(`  ${base[i] ?? ""}`);
		}

		return lines;
	}

	private renderTopEdge(theme: Theme, width: number): string {
		const inner = width - 2;
		if (this.topHiddenLines > 0) {
			const more = ` ↑ ${this.topHiddenLines} MORE `;
			if (visibleWidth(more) <= inner) {
				const fill = inner - visibleWidth(more);
				const left = Math.floor(fill / 2);
				return theme.fg("dim", `╭${"─".repeat(left)}${more}${"─".repeat(fill - left)}╮`);
			}
		}
		return theme.fg("dim", `╭${"─".repeat(inner)}╮`);
	}

	private renderBottomEdge(theme: Theme, width: number): string {
		const inner = width - 2;
		if (this.bottomHiddenLines > 0) {
			const more = ` ↓ ${this.bottomHiddenLines} MORE `;
			if (visibleWidth(more) <= inner) {
				const fill = inner - visibleWidth(more);
				const left = Math.floor(fill / 2);
				return theme.fg("dim", `╰${"─".repeat(left)}${more}${"─".repeat(fill - left)}╯`);
			}
		}
		return theme.fg("dim", `╰${"─".repeat(inner)}╯`);
	}

	private renderLeftControls(theme: Theme): string {
		const attach = theme.fg("muted", "+ @FILE");
		return this.modeLabel ? `${attach}  ${theme.fg("accent", this.modeLabel)}` : attach;
	}

	private renderModelRight(theme: Theme, maxWidth: number): string {
		const sendBadge = theme.fg("muted", " [↑]");
		const sendWidth = 4;
		if (!this.label) return maxWidth >= sendWidth ? sendBadge.trimStart() : "";

		const parts = this.label
			.split("·")
			.map((p) => p.trim())
			.filter(Boolean);
		let modelPart = "";
		let thinkingPart = "";

		if (parts.length >= 2) {
			const lastLower = parts[parts.length - 1].toLowerCase();
			if (lastLower in THINKING_SHORT) {
				thinkingPart = formatShortThinkingLevel(parts[parts.length - 1]);
				modelPart = formatShortModelName(parts[0]);
			} else {
				modelPart = formatShortModelName(parts[0]);
			}
		} else {
			modelPart = formatShortModelName(this.label);
		}

		const rawFull = thinkingPart ? `${modelPart} ${thinkingPart}` : modelPart;
		const showSend = maxWidth >= visibleWidth(rawFull) + sendWidth;
		const availForLabel = showSend ? maxWidth - sendWidth : maxWidth;
		if (availForLabel <= 0) return "";

		if (visibleWidth(rawFull) > availForLabel) {
			const clipped = sliceByColumn(rawFull, 0, availForLabel, true);
			return `${theme.fg("muted", clipped)}${showSend ? sendBadge : ""}`;
		}

		return `${theme.fg("muted", rawFull)}${showSend ? sendBadge : ""}`;
	}

	private renderControlRow(theme: Theme, width: number, innerWidth: number): string {
		const border = (ch: string) => theme.fg("dim", ch);
		const left = this.renderLeftControls(theme);
		const leftWidth = visibleWidth(left);

		if (leftWidth >= innerWidth) {
			const clipped = sliceByColumn(left, 0, innerWidth, true);
			const pad = Math.max(0, innerWidth - visibleWidth(clipped));
			return `${border("│")} ${clipped}${" ".repeat(pad)} ${border("│")}`;
		}

		const rightMax = Math.max(0, innerWidth - leftWidth - (leftWidth > 0 ? 2 : 0));
		const right = rightMax > 0 ? this.renderModelRight(theme, rightMax) : "";
		const rightWidth = visibleWidth(right);
		const gap = Math.max(0, innerWidth - leftWidth - rightWidth);

		const row = `${border("│")} ${left}${" ".repeat(gap)}${right} ${border("│")}`;
		return visibleWidth(row) <= width
			? row
			: `${border("│")} ${sliceByColumn(left, 0, innerWidth, true)} ${border("│")}`;
	}
}
