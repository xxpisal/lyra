import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { keyText } from "./keybinding-hints.ts";

/** One-line shortcut hints under the prompt. */
export class ShortcutBar implements Component {
	invalidate(): void {}

	render(width: number): string[] {
		const hints = [
			`${keyText("app.thinking.cycle").toUpperCase()}:MODE`,
			`${keyText("app.interrupt").toUpperCase()}:CANCEL`,
			`${keyText("app.tools.expand").toUpperCase()}:SHORTCUTS`,
		].join("   ");
		return [truncateToWidth(theme.fg("dim", `  ${hints}`), width)];
	}
}
