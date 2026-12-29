// Live invoke_harness log and completed invocation summary.
import { stripVTControlCharacters } from "node:util";
import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { foregroundAnsi, rgbColor, Text, visibleWidth } from "@earendil-works/pi-tui";
import { ToolActivity } from "./activity.ts";
import { getAppearance } from "./appearance.ts";
import { iconPrefix } from "./icons.ts";
import { motionFrame, reducedMotion } from "./motion.ts";
import { redactSecrets } from "./secrets.ts";
import type { SwarmRunOutcome } from "./swarm.ts";
import type { InvokeHarnessOutcome, SubHarnessRunResult } from "./types.ts";
import { reviewVerdict, verificationReport } from "./worker-reports.ts";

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
	const heading = `${iconPrefix("agents")}HARNESS · `;
	if (mode === "single" && harnessId) return paint(theme, "heading", heading + label(harnessId));
	const unit = mode === "chain" ? "STEP" : "AGENT";
	return paint(theme, "heading", `${heading}${mode.toUpperCase()} · ${count} ${unit}${count === 1 ? "" : "S"}`);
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

	/** Summarize observed activity only; the bounded preview is not a workspace diff or proof. */
	observations(): string {
		let writes = 0;
		let errors = 0;
		for (const { tool, end } of this.rows) {
			if (!end) continue;
			if (end.isError) errors++;
			else if (tool === "edit" || tool === "write") writes++;
		}
		return [
			writes && `${writes} WRITE${writes === 1 ? "" : "S"}`,
			errors && `${errors} TOOL ERROR${errors === 1 ? "" : "S"}`,
		]
			.filter(Boolean)
			.join(" · ");
	}

	override render(theme: Theme, expanded: boolean, finished: boolean): string {
		const stopped = finished || this.finishedAt !== undefined;
		const now = Date.now();
		const reduced = reducedMotion();
		const appearance = getAppearance();
		const visible = expanded
			? this.rows
			: this.rows.slice(appearance.density === "comfortable" ? -6 : -COLLAPSED_ROWS);
		const rows: DisplayRow[] = [];
		const running = paint(theme, "running", "RUNNING");
		const agent = (id: string) => `${paint(theme, "agent", label(id))} ${paint(theme, "muted", "»")} `;
		for (const { harnessId, name, path, started, end } of visible) {
			const frame = motionFrame(theme, name, now, reduced);
			const file = path ? ` ${paint(theme, "muted", path)}` : "";
			const interrupted = !end && stopped;
			rows.push({
				name:
					(appearance.timestamps
						? paint(theme, "muted", `${new Date(started).toTimeString().slice(0, 8)} `)
						: "") +
					agent(harnessId) +
					paint(theme, "muted", iconPrefix(name)) +
					frame.label +
					file,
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
		const body = aligned(rows);
		if (expanded || stopped || this.workers.size < 2) return body;
		return `${paint(theme, "running", `${this.workers.size} RUNNING IN PARALLEL`)}\n${body}`;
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

const verifyLabels = {
	failed: "VERIFY REPORTED FAILURE",
	blocked: "VERIFY BLOCKED",
	unknown: "VERIFY EXIT UNKNOWN",
	missing: "VERIFY REPORT MISSING",
	reported: "VERIFICATION UNCONFIRMED",
};

export function invocationSummary(
	theme: Theme,
	outcome: InvokeHarnessOutcome,
	usage: string,
	activity?: InvocationDisplay,
	view: "compact" | "expanded" = "compact",
): string {
	const elapsed = activity?.elapsed;
	const totals = [usage.toUpperCase(), elapsed === undefined ? "" : duration(elapsed)].filter(Boolean).join(" · ");
	if (view === "compact") {
		const { results } = outcome;
		const blockers: string[] = [];
		let completed = 0;
		const verify = new Set<ReturnType<typeof verificationReport>>();
		let missingReview = false;
		let changesRequested = false;
		for (const result of results) {
			const { kind, harnessId } = result;
			if (kind !== "completed") {
				blockers.push(`${label(harnessId)} ${kind === "failed" ? "FAILED" : "STOPPED"}`);
				continue;
			}
			completed++;
			if (harnessId === "verify") verify.add(verificationReport(result.output));
			if (harnessId === "reviewer") {
				const verdict = reviewVerdict(result.output);
				if (verdict === "request_changes") changesRequested = true;
				else if (!verdict) missingReview = true;
			}
		}
		const subject = results.length === 1 ? label(results[0].harnessId) : `${completed}/${results.length} WORKERS`;
		const headline = !results.length
			? "NO RESULTS"
			: results.length === 1 && !completed
				? blockers.shift()
				: `${subject} RETURNED`;
		const remaining = blockers.slice(0, 2).join(" · ") + (blockers.length > 2 ? ` +${blockers.length - 2}` : "");
		const observed = activity?.observations();
		return [
			paint(theme, completed < results.length ? "failed" : "heading", `  ${headline}`),
			remaining && paint(theme, "running", remaining),
			changesRequested && paint(theme, "running", "CHANGES REQUESTED"),
			missingReview && paint(theme, "running", "NO REVIEW VERDICT"),
			...Array.from(verify, (report) =>
				paint(theme, report === "failed" ? "failed" : "running", verifyLabels[report]),
			),
			observed && paint(theme, "muted", `RECENT: ${observed}`),
			totals && paint(theme, "muted", totals),
		]
			.filter(Boolean)
			.join(" · ");
	}
	const rows = aligned(
		outcome.results.map((result) => {
			const name = paint(theme, "agent", label(result.harnessId));
			if (result.kind === "completed" && result.harnessId === "verify") {
				const report = verificationReport(result.output);
				return { name, status: paint(theme, report === "failed" ? "failed" : "running", verifyLabels[report]) };
			}
			return { name, status: resultStatus(theme, result.kind) };
		}),
	);
	return [rows, totals && `  ${paint(theme, "muted", totals)}`].filter(Boolean).join("\n");
}

function isRailRow(row: unknown): boolean {
	return (
		!!row &&
		typeof row === "object" &&
		"harnessId" in row &&
		typeof row.harnessId === "string" &&
		"kind" in row &&
		((row.kind === "completed" && "output" in row && typeof row.output === "string") ||
			row.kind === "failed" ||
			row.kind === "aborted")
	);
}

/** Keep the registered live and expanded views; use persisted timing for compact rail results. */
export function invocationRail(name: "invoke_harness" | "run_swarm", next: ToolRenderers): ToolRenderers {
	const { renderCall, renderResult } = next;
	if (!renderCall || !renderResult) return next;
	return {
		...next,
		renderCall(args, theme, context) {
			if (name !== "run_swarm" || !context.rail || context.expanded) return renderCall(args, theme, context);
			const input = args && typeof args === "object" ? args : {};
			const surfaces = "surfaceTasks" in input && Array.isArray(input.surfaceTasks) ? input.surfaceTasks.length : 0;
			const patterns = "patternTasks" in input && Array.isArray(input.patternTasks) ? input.patternTasks.length : 0;
			return new Text(theme.bold(`SWARM · ${surfaces} SURFACE + ${patterns} PATTERN → TRIAGE`), 0, 0);
		},
		renderResult(result, options, theme, context) {
			const original = () => renderResult(result, options, theme, context);
			if (!context.rail || options.isPartial) return original();
			if (result.details?.kind === "error") context.setRailStatus?.("error");
			if (result.details?.kind !== "completed") return original();

			// Replay details are untyped. Check the fields used by the rail before reporting a status.
			const outcome: InvokeHarnessOutcome | SwarmRunOutcome = result.details.outcome;
			if (!Number.isFinite(outcome?.usage?.totalTokens) || !Number.isFinite(outcome?.usage?.cost)) return original();
			let summary: InvokeHarnessOutcome;
			let bucket: SwarmRunOutcome["bucket"] | undefined;
			if (name === "run_swarm") {
				const swarm = outcome as SwarmRunOutcome;
				bucket = swarm.bucket;
				if (
					!Array.isArray(swarm.surfaceResults) ||
					!Array.isArray(swarm.patternResults) ||
					!["page_now", "queue_review", "clean_run", "degraded"].includes(bucket)
				)
					return original();
				const results = [...swarm.surfaceResults, ...swarm.patternResults];
				if (swarm.judgeResult !== undefined) results.push(swarm.judgeResult);
				summary = { mode: "parallel", results, usage: swarm.usage };
			} else {
				summary = outcome as InvokeHarnessOutcome;
			}
			const {
				results,
				usage: { totalTokens, cost },
			} = summary;
			if (!Array.isArray(results) || !results.every(isRailRow)) return original();
			if (results.some((row) => row.kind === "failed")) context.setRailStatus?.("error");
			else if (results.some((row) => row.kind === "aborted")) context.setRailStatus?.("cancelled");
			else if (
				bucket === "degraded" ||
				results.some(
					(row) =>
						row.kind === "completed" &&
						row.harnessId === "verify" &&
						verificationReport(row.output) !== "reported",
				)
			)
				context.setRailStatus?.("warning");

			if (options.expanded || (!bucket && context.durationMs === undefined)) return original();
			const usage = `${totalTokens.toLocaleString("en-US")} TOKENS · $${cost.toFixed(4)}`;
			const totals = context.durationMs === undefined ? usage : `${usage} · ${duration(context.durationMs)}`;
			const rows = invocationSummary(theme, summary, totals);
			return new Text(bucket ? `${rows}\n  TRIAGE · ${bucket.toUpperCase()}` : rows, 0, 0);
		},
	};
}
