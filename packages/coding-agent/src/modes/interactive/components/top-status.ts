import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import { theme } from "../theme/theme.ts";
import { formatCwdForFooter, formatTokens } from "./footer.ts";

function alignRow(left: string, right: string, width: number): string {
	if (width <= 0) return `${left}  ${right}`.trimEnd();
	const leftWidth = visibleWidth(left);
	const rightWidth = visibleWidth(right);
	if (leftWidth + rightWidth + 2 <= width) {
		return `${left}${" ".repeat(width - leftWidth - rightWidth)}${right}`;
	}
	return truncateToWidth(left, width);
}

function formatCompactTokens(count: number): string {
	return formatTokens(count).replace("k", "K").replace("m", "M");
}

/** One-line top strip: cwd on the left, context tokens on the right. */
export class TopStatusBar implements Component {
	private session: AgentSession;

	constructor(session: AgentSession) {
		this.session = session;
	}

	setSession(session: AgentSession): void {
		this.session = session;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const cwd = formatCwdForFooter(this.session.sessionManager.getCwd(), process.env.HOME || process.env.USERPROFILE);
		const usage = this.session.getContextUsage();
		const window = usage?.contextWindow ?? this.session.model?.contextWindow ?? 0;
		const tokens = usage?.tokens;
		const right =
			tokens !== null && tokens !== undefined && window > 0
				? `${formatCompactTokens(tokens)} / ${formatCompactTokens(window)}`
				: window > 0
					? `? / ${formatCompactTokens(window)}`
					: "";
		const left = theme.fg("muted", `  ${cwd}`);
		const rightText = right ? theme.fg("dim", `${right}  `) : "";
		return [alignRow(left, rightText, width)];
	}
}
