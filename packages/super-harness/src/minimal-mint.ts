// Minimal Mint only changes the assistant's Markdown, not the surrounding terminal UI.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type MarkdownTheme, parseColor } from "@earendil-works/pi-tui";

const palette = {
	heading: parseColor("#67D4C0"),
	body: parseColor("#E2E8F0"),
	border: parseColor("#475569"),
	secondary: parseColor("#94A3B8"),
	success: parseColor("#6BCB95"),
	warning: parseColor("#E5B567"),
	error: parseColor("#E87979"),
};

export function minimalMint(base: MarkdownTheme, active: Pick<Theme, "name" | "appearance" | "style">): MarkdownTheme {
	if (process.env.NO_COLOR) return base;
	// The active theme is a live proxy. Existing messages follow theme changes on redraw.
	const enabled = () =>
		active.appearance === "dark" &&
		(active.name === "system" || active.name === "dark" || active.name === "lyra-prism-twilight");
	const tint = (key: keyof typeof palette, fallback?: (text: string) => string) => (text: string) =>
		enabled() ? active.style(text, { fg: palette[key] }) : (fallback?.(text) ?? text);
	const prose = tint("body", base.prose);
	return {
		...base,
		prose,
		heading: tint("heading", base.heading),
		headingSub: tint("heading", base.headingSub ?? base.heading),
		tableBorder: tint("border", base.tableBorder),
		hr: tint("border", base.hr),
		quoteBorder: tint("border", base.quoteBorder),
		quote: tint("secondary", base.quote),
		code: tint("secondary", base.code),
		codeBlockBorder: tint("border", base.codeBlockBorder),
		link: tint("body", base.link),
		linkUrl: tint("secondary", base.linkUrl),
		listBullet: tint("secondary", base.listBullet),
		proseLine(line) {
			if (!enabled()) return base.proseLine?.(line) ?? prose(line);
			const label = /^(?:✓|✗|High:|Medium:|Low:)(?=\s)/.exec(line)?.[0];
			if (!label) return prose(line);
			const color =
				label === "✓"
					? palette.success
					: label === "Medium:"
						? palette.warning
						: label === "Low:"
							? palette.secondary
							: palette.error;
			return active.style(label, { fg: color }) + prose(line.slice(label.length));
		},
	};
}
