// Hairline single-line prompt editor: one top hairline divider, no box walls, right-aligned model label.
import {
	CustomEditor,
	type CustomEditorOptions,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { type EditorTheme, sliceByColumn, type TUI, visibleWidth } from "@earendil-works/pi-tui";

const BOTTOM_MARKER = "\u0000LYRA_HAIRLINE_BOTTOM\u0000";

/** Minimal prompt editor with a single top hairline and inline right-aligned model label. */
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
		this.label = label.trim().toUpperCase();
		super.setBottomLabel(label);
	}

	/** Set an optional pinned Lyra mode badge (e.g. CODING, RESEARCH); empty/undefined hides it. */
	setModeLabel(mode: string | undefined): void {
		this.modeLabel = mode ? mode.trim().toUpperCase() : "";
	}

	private displayLabel(): string {
		if (!this.modeLabel) return this.label;
		return this.label ? `${this.label} · ${this.modeLabel}` : this.modeLabel;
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
		if (width < 8) {
			return super.render(width).map((line) => (line === BOTTOM_MARKER ? theme.fg("dim", "─".repeat(width)) : line));
		}

		// Reserve 4 cols for "  › " on the first line (and "    " on wrapped lines) + 2 cols right margin.
		const innerWidth = width - 6;
		const base = super.render(innerWidth);
		const bottomIdx = base.indexOf(BOTTOM_MARKER);
		if (bottomIdx === -1) return base;

		const promptLines = base.slice(1, bottomIdx);
		const caret = theme.fg("accent", "›");
		const trimmedFirst = (promptLines[0] ?? "").trimEnd();
		const fullLabel = this.displayLabel();
		const labelWidth = visibleWidth(fullLabel);
		const inlineLabel =
			fullLabel.length > 0 &&
			promptLines.length === 1 &&
			4 + visibleWidth(trimmedFirst) + 2 + labelWidth + 2 <= width;

		const lines: string[] = [this.renderTopHairline(theme, width, !inlineLabel)];

		for (let i = 0; i < promptLines.length; i++) {
			if (i === 0 && inlineLabel) {
				const gap = width - 4 - visibleWidth(trimmedFirst) - labelWidth - 2;
				lines.push(`  ${caret} ${trimmedFirst}${" ".repeat(gap)}${theme.fg("text", fullLabel)}  `);
				continue;
			}
			const lead = i === 0 ? `  ${caret} ` : "    ";
			lines.push(`${lead}${promptLines[i] ?? ""}`);
		}

		if (this.bottomHiddenLines > 0) {
			const more = ` ↓ ${this.bottomHiddenLines} more `;
			const fill = Math.max(0, width - visibleWidth(more));
			const left = Math.floor(fill / 2);
			lines.push(theme.fg("dim", `${"─".repeat(left)}${more}${"─".repeat(fill - left)}`));
		}

		for (let i = bottomIdx + 1; i < base.length; i++) {
			lines.push(`  ${base[i] ?? ""}`);
		}

		return lines;
	}

	private renderTopHairline(theme: Theme, width: number, showLabel: boolean): string {
		if (this.topHiddenLines > 0) {
			const more = ` ↑ ${this.topHiddenLines} more `;
			const fill = Math.max(0, width - visibleWidth(more));
			const left = Math.floor(fill / 2);
			return theme.fg("dim", `${"─".repeat(left)}${more}${"─".repeat(fill - left)}`);
		}
		const fullLabel = this.displayLabel();
		if (!showLabel || !fullLabel) return theme.fg("dim", "─".repeat(width));
		const maxLabel = Math.max(0, width - 4);
		const clipped = visibleWidth(fullLabel) > maxLabel ? sliceByColumn(fullLabel, 0, maxLabel, true) : fullLabel;
		const fill = Math.max(0, width - visibleWidth(clipped) - 4);
		return `${theme.fg("dim", `${"─".repeat(fill)} `)}${theme.fg("text", clipped)}${theme.fg("dim", " ──")}`;
	}
}
