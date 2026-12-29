import { type Component, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { formatTokens } from "./footer.ts";
import { StatusIndicator } from "./status-indicator.ts";

export interface StreamingStatusState {
	startedAt: number;
	tokens: number;
	message?: string;
}

function formatElapsed(ms: number): string {
	const tenths = Math.max(0, Math.round(ms / 100));
	const hours = Math.floor(tenths / 36000);
	const minutes = Math.floor(tenths / 600) % 60;
	const seconds = ((tenths % 600) / 10).toFixed(1);
	return `${hours ? `${hours}H ` : ""}${hours || minutes ? `${minutes}M ` : ""}${seconds}S`;
}

/** Compact streaming line above the prompt: message and spinner, then elapsed / tokens / [STOP]. */
export class StreamingStatusLine extends StatusIndicator implements Component {
	private getState: () => StreamingStatusState;

	constructor(ui: TUI, getState: () => StreamingStatusState) {
		super(
			"working",
			ui,
			(spinner) => theme.fg("muted", spinner),
			(text) => theme.fg("muted", text),
			"RESPONDING...",
		);
		this.getState = getState;
	}

	override render(width: number): string[] {
		const state = this.getState();
		const elapsedText = formatElapsed(Date.now() - state.startedAt);
		const message = state.message || `RESPONDING... ${elapsedText}`;
		const spinner = this.getRenderedIndicator();
		const left = theme.fg("muted", message) + (spinner ? ` ${spinner}` : "");
		const tokens = state.tokens > 0 ? ` · ${formatTokens(state.tokens).toUpperCase()}` : "";
		const right = theme.fg("dim", `${elapsedText}${tokens} · [STOP]  `);
		const leftWidth = visibleWidth(left);
		const rightWidth = visibleWidth(right);
		if (width <= 0) return [`${left}  ${right}`.trimEnd()];
		if (leftWidth + rightWidth + 2 <= width) {
			return [`${left}${" ".repeat(width - leftWidth - rightWidth)}${right}`];
		}
		return [truncateToWidth(left, width)];
	}
}
