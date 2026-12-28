import { type Component, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { formatTokens } from "./footer.ts";
import { StatusIndicator } from "./status-indicator.ts";

export interface StreamingStatusState {
	startedAt: number;
	tokens: number;
	message?: string;
}

/** Compact streaming line above the prompt: spinner + Responding, then elapsed / tokens / [stop]. */
export class StreamingStatusLine extends StatusIndicator implements Component {
	private getState: () => StreamingStatusState;

	constructor(ui: TUI, getState: () => StreamingStatusState) {
		super(
			"working",
			ui,
			(spinner) => theme.fg("muted", spinner),
			(text) => theme.fg("muted", text),
			"Responding...",
		);
		this.getState = getState;
	}

	override render(width: number): string[] {
		const state = this.getState();
		const elapsed = Math.max(0, (Date.now() - state.startedAt) / 1000);
		const elapsedText = `${elapsed.toFixed(1)}s`;
		const message = state.message || `Responding... ${elapsedText}`;
		const spinner = this.getRenderedIndicator();
		const left = theme.fg("muted", message) + (spinner ? ` ${spinner}` : "");
		const tokens = state.tokens > 0 ? ` · ${formatTokens(state.tokens).replace("k", "K")}` : "";
		const right = theme.fg("dim", `${elapsedText}${tokens} · [stop]  `);
		const leftWidth = visibleWidth(left);
		const rightWidth = visibleWidth(right);
		if (width <= 0) return [`${left}  ${right}`.trimEnd()];
		if (leftWidth + rightWidth + 2 <= width) {
			return [`${left}${" ".repeat(width - leftWidth - rightWidth)}${right}`];
		}
		return [truncateToWidth(left, width)];
	}
}
