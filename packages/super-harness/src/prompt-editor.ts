// Compact open-rules composer: top and bottom horizontal rules, open sides, LLM-backed inline prompt suggestions.
import {
	CustomEditor,
	type CustomEditorOptions,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { type EditorTheme, sliceByColumn, type TUI, visibleWidth } from "@earendil-works/pi-tui";

const BOTTOM_MARKER = "\u0000LYRA_BOX_BOTTOM\u0000";
const PLACEHOLDER = "DESCRIBE A TASK OR ASK A QUESTION";
const DEFAULT_SUGGESTION_DEBOUNCE_MS = 350;
const MAX_SUGGESTION_CHARS = 120;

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

/** Async provider returning a short continuation suffix (or full prompt) for the current partial input. */
export type PromptSuggestionProvider = (text: string, signal: AbortSignal) => Promise<string | undefined>;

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

function normalizeSuggestion(text: string, raw: string | undefined): string {
	if (!raw) return "";
	const firstLine = raw.split(/\r?\n/).find((line) => line.trim().length > 0);
	if (!firstLine) return "";
	let candidate = firstLine.trimEnd();
	const trimmedBoth = candidate.trim();
	if (
		trimmedBoth.length >= 2 &&
		((trimmedBoth.startsWith('"') && trimmedBoth.endsWith('"')) ||
			(trimmedBoth.startsWith("'") && trimmedBoth.endsWith("'")) ||
			(trimmedBoth.startsWith("`") && trimmedBoth.endsWith("`")))
	) {
		candidate = trimmedBoth.slice(1, -1);
	}
	const leadingTrimmed = candidate.trimStart();
	if (leadingTrimmed.toLowerCase().startsWith(text.toLowerCase())) {
		candidate = leadingTrimmed.slice(text.length);
	}
	if (!candidate || !candidate.trim() || /[\r\n]/.test(candidate)) return "";
	return candidate.slice(0, MAX_SUGGESTION_CHARS);
}

/** Compact open-rules prompt editor: top and bottom horizontal rules with open sides and live LLM suggestions. */
export class LyraPromptEditor extends CustomEditor {
	private readonly editorTui: TUI;
	private readonly getTheme: () => Theme;
	private readonly editorKeybindings: KeybindingsManager;
	private readonly onModeCycle?: () => void;
	private readonly suggestPrompt?: PromptSuggestionProvider;
	private readonly suggestionDebounceMs: number;
	private topHiddenLines = 0;
	private bottomHiddenLines = 0;
	private suggestionFull = "";
	private suggestionTimer: ReturnType<typeof setTimeout> | undefined;
	private suggestionAbort: AbortController | undefined;
	private suggestionRequestId = 0;

	constructor(
		tui: TUI,
		editorTheme: EditorTheme,
		keybindings: KeybindingsManager,
		getTheme: () => Theme,
		options?: CustomEditorOptions & {
			onModeCycle?: () => void;
			suggestPrompt?: PromptSuggestionProvider;
			suggestionDebounceMs?: number;
		},
	) {
		super(tui, editorTheme, keybindings, { ...options, boxed: false });
		this.editorTui = tui;
		this.getTheme = getTheme;
		this.editorKeybindings = keybindings;
		this.onModeCycle = options?.onModeCycle;
		this.suggestPrompt = options?.suggestPrompt;
		this.suggestionDebounceMs = options?.suggestionDebounceMs ?? DEFAULT_SUGGESTION_DEBOUNCE_MS;
	}

	/** Cancel any pending suggestion timer or in-flight request and clear the current ghost text. */
	clearInlineSuggestion(): void {
		if (this.suggestionTimer !== undefined) {
			clearTimeout(this.suggestionTimer);
			this.suggestionTimer = undefined;
		}
		if (this.suggestionAbort) {
			this.suggestionAbort.abort();
			this.suggestionAbort = undefined;
		}
		this.suggestionRequestId++;
		this.suggestionFull = "";
	}

	override setText(text: string): void {
		this.clearInlineSuggestion();
		super.setText(text);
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
		const suffix = this.getInlineSuggestion();
		if (
			suffix &&
			(this.editorKeybindings.matches(data, "tui.input.tab") ||
				this.editorKeybindings.matches(data, "tui.editor.cursorRight"))
		) {
			const accepted = `${this.getText()}${suffix}`;
			this.clearInlineSuggestion();
			super.setText(accepted);
			return;
		}
		super.handleInput(data);
		this.scheduleSuggestion();
	}

	override setBottomLabel(label: string): void {
		super.setBottomLabel(label);
	}

	/** Keep API compatible with callers; mode badge now renders in the footer strip. */
	setModeLabel(_mode: string | undefined): void {}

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

		// Reserve 4 cols for 2-space side padding with open sides (no vertical borders).
		const innerWidth = width - 4;
		const base = super.render(innerWidth);
		const bottomIdx = base.indexOf(BOTTOM_MARKER);
		if (bottomIdx === -1) return base;

		const promptLines = base.slice(1, bottomIdx);
		const lines: string[] = [this.renderTopEdge(theme, width)];

		const isEmpty = this.getText().length === 0;
		const inlineSuffix = isEmpty ? "" : this.getInlineSuggestion();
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
			} else if (i === 0 && inlineSuffix) {
				const trimmed = content.trimEnd();
				const avail = innerWidth - visibleWidth(trimmed);
				if (avail > 1) {
					const ghost =
						visibleWidth(inlineSuffix) <= avail ? inlineSuffix : sliceByColumn(inlineSuffix, 0, avail, true);
					content = `${trimmed}${theme.fg("dim", ghost)}`;
				}
			}
			const pad = Math.max(0, innerWidth - visibleWidth(content));
			lines.push(`  ${content}${" ".repeat(pad)}  `);
		}

		lines.push(this.renderBottomEdge(theme, width));

		for (let i = bottomIdx + 1; i < base.length; i++) {
			lines.push(`  ${base[i] ?? ""}`);
		}

		return lines;
	}

	private getEligibleText(): string {
		if (this.isShowingAutocomplete()) return "";
		const lines = this.getLines();
		if (lines.length !== 1) return "";
		const text = lines[0] ?? "";
		if (text.trim().length < 3 || text.startsWith("/") || text.includes("@")) return "";
		const cursor = this.getCursor();
		if (cursor.line !== 0 || cursor.col !== text.length) return "";
		return text;
	}

	private getInlineSuggestion(): string {
		const text = this.getEligibleText();
		if (!text || !this.suggestionFull) return "";
		if (
			this.suggestionFull.length > text.length &&
			this.suggestionFull.toLowerCase().startsWith(text.toLowerCase())
		) {
			return this.suggestionFull.slice(text.length);
		}
		return "";
	}

	private scheduleSuggestion(): void {
		if (!this.suggestPrompt) return;
		const text = this.getEligibleText();
		if (!text) {
			this.clearInlineSuggestion();
			return;
		}
		if (this.getInlineSuggestion()) return;
		this.clearInlineSuggestion();
		const requestId = this.suggestionRequestId;
		this.suggestionTimer = setTimeout(() => {
			this.suggestionTimer = undefined;
			if (requestId !== this.suggestionRequestId || this.getEligibleText() !== text) return;
			const controller = new AbortController();
			this.suggestionAbort = controller;
			const provider = this.suggestPrompt;
			if (!provider) return;
			void (async () => {
				try {
					const raw = await provider(text, controller.signal);
					if (controller.signal.aborted || requestId !== this.suggestionRequestId) return;
					const suffix = normalizeSuggestion(text, raw);
					if (!suffix) return;
					const currentText = this.getEligibleText();
					const full = `${text}${suffix}`;
					if (
						currentText &&
						full.length > currentText.length &&
						full.toLowerCase().startsWith(currentText.toLowerCase())
					) {
						this.suggestionFull = full;
						this.editorTui.requestRender();
					}
				} catch {
					// Suggestions are best-effort; ignore provider errors or cancellations.
				} finally {
					if (this.suggestionAbort === controller) {
						this.suggestionAbort = undefined;
					}
				}
			})();
		}, this.suggestionDebounceMs);
	}

	private renderTopEdge(theme: Theme, width: number): string {
		if (this.topHiddenLines > 0) {
			const more = ` ↑ ${this.topHiddenLines} MORE `;
			if (visibleWidth(more) <= width) {
				const fill = width - visibleWidth(more);
				const left = Math.floor(fill / 2);
				return theme.fg("dim", `${"─".repeat(left)}${more}${"─".repeat(fill - left)}`);
			}
		}
		return theme.fg("dim", "─".repeat(width));
	}

	private renderBottomEdge(theme: Theme, width: number): string {
		if (this.bottomHiddenLines > 0) {
			const more = ` ↓ ${this.bottomHiddenLines} MORE `;
			if (visibleWidth(more) <= width) {
				const fill = width - visibleWidth(more);
				const left = Math.floor(fill / 2);
				return theme.fg("dim", `${"─".repeat(left)}${more}${"─".repeat(fill - left)}`);
			}
		}
		return theme.fg("dim", "─".repeat(width));
	}
}
