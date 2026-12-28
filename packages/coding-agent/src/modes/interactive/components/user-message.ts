import { Container, Markdown, type MarkdownTheme, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/** Format a timestamp as `HH:MM AM/PM` for the prompt band. */
export function formatPromptClock(timestamp?: string): string {
	const date = timestamp ? new Date(timestamp) : new Date();
	if (Number.isNaN(date.getTime())) return "";
	const minutes = String(date.getMinutes()).padStart(2, "0");
	const suffix = date.getHours() >= 12 ? "PM" : "AM";
	const hours = String(date.getHours() % 12 || 12).padStart(2, "0");
	return `${hours}:${minutes} ${suffix}`;
}

/**
 * Component that renders a user message
 */
export class UserMessageComponent extends Container {
	private text: string;
	private markdownTheme: MarkdownTheme;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;
	private bandCache?: { width: number; source: readonly string[]; lines: string[] };
	private zoneLines?: { source: readonly string[]; lines: string[] };

	constructor(
		text: string,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super();
		this.text = text;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.rebuild();
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		this.rebuild();
	}

	private rebuild(): void {
		this.clear();
		this.addChild(
			new Markdown(
				this.text,
				this.outputPad,
				0,
				this.markdownTheme,
				{
					color: (content: string) => theme.fg("userMessageText", content),
				},
				{
					preserveOrderedListMarkers: true,
					preserveBackslashEscapes: true,
					transform: createMarkdownTransform(
						"user",
						() => false,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					),
				},
			),
		);
	}

	override render(width: number): readonly string[] {
		const clock = formatPromptClock(this.timestamp);
		const prefix = `${theme.fg("muted", "›")} `;
		const suffix = clock ? ` ${theme.fg("dim", clock)} ` : " ";
		const prefixWidth = 2;
		const suffixWidth = clock ? visibleWidth(clock) + 2 : 1;
		const innerWidth = Math.max(1, width - prefixWidth - suffixWidth);
		const source = super.render(innerWidth);
		if (source.length === 0) {
			return source;
		}

		let banded =
			this.bandCache?.source === source && this.bandCache.width === width ? this.bandCache.lines : undefined;
		if (!banded) {
			banded = source.map((line, index) => {
				const body = truncateToWidth(line, innerWidth, "");
				const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(body)));
				const left = index === 0 ? prefix : "  ";
				const right = index === 0 ? suffix : " ".repeat(suffixWidth);
				return theme.bg("userMessageBg", `${left}${body}${pad}${right}`);
			});
			this.bandCache = { width, source, lines: banded };
		}

		if (this.zoneLines?.source !== banded) {
			const zoned = [...banded];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			zoned[zoned.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[zoned.length - 1];
			this.zoneLines = { source: banded, lines: zoned };
		}
		return this.zoneLines.lines;
	}
}
