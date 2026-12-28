// Live invoke_harness log and completed invocation summary.
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, rgbColor, Text, visibleWidth } from "@earendil-works/pi-tui";
import { ToolActivity } from "./activity.ts";
import { iconPrefix } from "./icons.ts";
import { motionFrame, reducedMotion } from "./motion.ts";
import { redactSecrets } from "./secrets.ts";
import type { InvokeHarnessOutcome, SubHarnessRunResult } from "./types.ts";

const COLLAPSED_ROWS = 3;
const specialistNames = new Map([
	["reviewer", "Review"],
	["triage", "Analyze"],
	["statechart", "Analyze"],
	["coding", "Coding"],
	["research", "Research"],
	["verify", "Verify"],
	["security", "Security"],
	["browser", "Browser"],
	["agy", "AGY"],
]);

const palette = {
	heading: rgbColor(255, 255, 255),
	agent: rgbColor(92, 220, 255),
	running: rgbColor(255, 191, 76),
	done: rgbColor(109, 235, 177),
	failed: rgbColor(255, 124, 112),
	muted: rgbColor(139, 148, 162),
};

const themeTokens = {
	heading: "text",
	agent: "accent",
	running: "warning",
	done: "success",
	failed: "error",
	muted: "muted",
} as const;

function paint(theme: Theme, color: keyof typeof palette, text: string): string {
	if (theme.name?.startsWith("lyra-")) return theme.fg(themeTokens[color], text);
	return `${foregroundAnsi(palette[color], theme.getColorMode())}${text}\x1b[39m`;
}

function label(value: string): string {
	if (value.length > 128) return "…";
	const clean = stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
	const text = redactSecrets(clean).text.trim().toUpperCase();
	return text.length > 32 ? `${text.slice(0, 31)}…` : text || "…";
}

function duration(ms: number): string {
	return ms < 1000 ? `${Math.max(0, ms)}MS` : `${(ms / 1000).toFixed(1)}S`;
}

function resultStatus(theme: Theme, kind: SubHarnessRunResult["kind"]): string {
	switch (kind) {
		case "completed":
			return paint(theme, "done", `${iconPrefix("completed", "✓ ")}DONE`);
		case "failed":
			return paint(theme, "failed", `${iconPrefix("failed", "× ")}FAILED`);
		case "aborted":
			return paint(theme, "muted", "– STOPPED");
	}
}

interface DisplayRow {
	name: string;
	glyph?: string;
	status: string;
	timing?: string;
	diff?: string[];
}

function aligned(rows: DisplayRow[]): string {
	const widths = rows.map(({ name }) => visibleWidth(name));
	const width = Math.max(0, ...widths);
	const statusWidth = Math.max(0, ...rows.map(({ status }) => visibleWidth(status)));
	return rows
		.map(({ name, glyph, status, timing, diff }, i) => {
			const gap = " ".repeat(width - widths[i] + 2);
			const motion = glyph === undefined ? "" : `${glyph} `;
			const time = timing ? " ".repeat(statusWidth - visibleWidth(status) + 1) + timing : "";
			const line = `  ${name}${gap}${motion}${status}${time}`;
			return diff?.length ? `${line}\n${diff.join("\n")}` : line;
		})
		.join("\n");
}

export function invocationTitle(
	theme: Theme,
	mode: InvokeHarnessOutcome["mode"],
	count: number,
	harnessId?: string,
): string {
	const heading = `${iconPrefix("agents")}INVOKE-HARNESS · ${mode.toUpperCase()} · `;
	if (mode === "single" && harnessId) return paint(theme, "heading", heading + label(harnessId));
	const unit = mode === "chain" ? "STEP" : "AGENT";
	return paint(theme, "heading", `${heading}${count} ${unit}${count === 1 ? "" : "S"}`);
}

export class InvocationDisplay extends ToolActivity {
	private readonly started = Date.now();
	private finishedAt?: number;
	private readonly workers = new Map<string, string>();

	workerStarted(id: string, runId = id): void {
		this.workers.set(runId, id);
	}

	workerDone(runId: string): void {
		this.workers.delete(runId);
	}

	finish(): void {
		this.finishedAt ??= Date.now();
	}

	get elapsed(): number | undefined {
		return this.finishedAt === undefined ? undefined : this.finishedAt - this.started;
	}

	override render(theme: Theme, expanded: boolean, finished: boolean): string {
		const stopped = finished || this.finishedAt !== undefined;
		const now = Date.now();
		const reduced = reducedMotion();
		const visible = expanded ? this.rows : this.rows.slice(-COLLAPSED_ROWS);
		const rows: DisplayRow[] = [];
		const running = paint(theme, "running", "RUNNING");
		const agent = (id: string) => `${paint(theme, "agent", label(id))} ${paint(theme, "muted", "»")} `;
		for (const { harnessId, name, path, started, end } of visible) {
			const frame = motionFrame(theme, name, now, reduced);
			const file = path ? ` ${paint(theme, "muted", path)}` : "";
			const interrupted = !end && stopped;
			rows.push({
				name: agent(harnessId) + paint(theme, "muted", iconPrefix(name)) + frame.label + file,
				glyph: end || stopped ? "    " : frame.glyph,
				status: end
					? resultStatus(theme, end.isError ? "failed" : "completed")
					: interrupted
						? paint(theme, "muted", "– INTERRUPTED")
						: running,
				timing: interrupted ? undefined : paint(theme, "muted", duration(end?.elapsed ?? now - started)),
				diff: expanded && end ? this.diffLines(theme, end.diff) : undefined,
			});
		}
		if (!stopped) {
			for (const [runId, id] of this.workers) {
				if (visible.some((row) => !row.end && row.id.startsWith(`${runId}:`))) continue;
				const frame = motionFrame(theme, specialistNames.get(id) ?? "Working", now, reduced);
				rows.push({ name: agent(id) + frame.label, glyph: frame.glyph, status: running });
			}
		}
		return aligned(rows);
	}

	// The existing TUI redraw clock drives both motion and elapsed time.
	override live(theme: Theme, expanded: boolean) {
		const text = new Text("", 0, 0);
		return {
			invalidate: () => text.invalidate(),
			render: (width: number) => {
				text.setText(this.render(theme, expanded, false));
				return text.render(width);
			},
		};
	}
}

export function invocationSummary(
	theme: Theme,
	outcome: InvokeHarnessOutcome,
	usage: string,
	activity?: InvocationDisplay,
): string {
	const rows = aligned(
		outcome.results.map(({ harnessId, kind }) => ({
			name: paint(theme, "agent", label(harnessId)),
			status: resultStatus(theme, kind),
		})),
	);
	const elapsed = activity?.elapsed;
	const totals = [usage.toUpperCase(), elapsed === undefined ? "" : duration(elapsed)].filter(Boolean).join(" · ");
	return [rows, totals && `  ${paint(theme, "muted", totals)}`].filter(Boolean).join("\n");
}
