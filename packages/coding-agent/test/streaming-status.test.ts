import { type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { StreamingStatusLine } from "../src/modes/interactive/components/streaming-status.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("StreamingStatusLine", () => {
	it("uppercases status labels and units without changing styled output or paths", () => {
		initTheme("dark");
		vi.spyOn(Date, "now").mockReturnValue(500);
		const ui = { requestRender: vi.fn() } as unknown as TUI;
		const message = "Reading \x1b[32msrc/MyFile.ts\x1b[0m";
		const indicator = new StreamingStatusLine(ui, () => ({ startedAt: 0, tokens: 53000, message }));
		try {
			const line = indicator.render(80)[0]!;
			expect(line).toContain(message);
			expect(line).toContain(theme.fg("dim", "0.5S · 53K · [STOP]  "));
			expect(visibleWidth(line)).toBe(80);
		} finally {
			indicator.dispose();
		}
	});

	it("uses uppercase hours, minutes and seconds in both the default message and stats", () => {
		initTheme("dark");
		vi.spyOn(Date, "now").mockReturnValue(3_723_400);
		const ui = { requestRender: vi.fn() } as unknown as TUI;
		const indicator = new StreamingStatusLine(ui, () => ({ startedAt: 0, tokens: 1_500_000 }));
		try {
			const line = stripAnsi(indicator.render(80)[0]!);
			expect(line).toContain("RESPONDING... 1H 2M 3.4S");
			expect(line).toContain("1H 2M 3.4S · 1.5M · [STOP]");
		} finally {
			indicator.dispose();
		}
	});
});
