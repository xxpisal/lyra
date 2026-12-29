// Lyra's shell policy and responsive ls/find views.
import { stripVTControlCharacters } from "node:util";
import {
	DEFAULT_MAX_BYTES,
	type ExtensionAPI,
	type FindToolDetails,
	formatSize,
	type LsToolDetails,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { invocationRail } from "./invocation-display.ts";

const previewSize = 8;

type GridState = { count?: number };

/** Apply Lyra's rail to every tool and customize compact tool views. */
export function registerLsRenderer(pi: ExtensionAPI): void {
	const ls = gridRenderer("ls");
	const find = gridRenderer("find");
	pi.registerToolRenderer((name, next) => {
		if (name === "ls") return ls;
		if (name === "find") return find;
		const renderer = next();
		const slots =
			renderer && (name === "invoke_harness" || name === "run_swarm") ? invocationRail(name, renderer) : renderer;
		return { ...slots, renderShell: "rail" };
	});
}

function gridRenderer(name: "ls" | "find"): ToolRenderers {
	const search = name === "find";
	const empty = search ? "No files found matching pattern" : "(empty directory)";
	const singular = search ? "MATCH" : "ENTRY";
	const plural = search ? "MATCHES" : "ENTRIES";
	return {
		renderShell: "rail",
		renderCall(args, theme, context) {
			const state: GridState = context.state;
			// The resolver also receives incomplete, unvalidated tool arguments.
			const input = args && typeof args === "object" ? args : {};
			const path = "path" in input && typeof input.path === "string" ? clean(input.path) || "." : ".";
			const pattern = "pattern" in input && typeof input.pattern === "string" ? clean(input.pattern) : "";
			const command = search ? `find ${pattern} in ${path}` : `ls ${path}`;
			const limit =
				"limit" in input && typeof input.limit === "number" ? theme.fg("dim", `  LIMIT ${input.limit}`) : "";
			const title = `${theme.bold(search ? "FIND" : "LIST")}  ${theme.fg("accent", command)}${limit}`;
			return layout((width, total) => {
				if (total === undefined) return [title];
				const count = theme.fg("dim", `${total} ${total === 1 ? singular : plural}`);
				const gap = width - visibleWidth(title) - visibleWidth(count);
				return gap >= 2 ? [title + " ".repeat(gap) + count] : [title, count];
			}, state);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			const state: GridState = context.state;
			const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
			const lines = text.split("\n").map(clean).filter(Boolean);
			if (context.isError) {
				state.count = undefined;
				return layout(() => [theme.fg("error", "ERROR"), ...lines]);
			}

			const details: (LsToolDetails & FindToolDetails) | undefined = result.details;
			const warnings: string[] = [];
			if (details?.resultLimitReached) warnings.push(`${details.resultLimitReached} RESULTS LIMIT`);
			if (details?.entryLimitReached) warnings.push(`${details.entryLimitReached} ENTRIES LIMIT`);
			if (details?.truncation?.truncated) {
				warnings.push(`${formatSize(details.truncation.maxBytes ?? DEFAULT_MAX_BYTES)} LIMIT`);
			}
			// Each tool appends its actionable limit notice after a blank line. It isn't a filename.
			const notice = warnings.length && /\n\r?\n\[.*limit reached.*\]\s*$/.test(text) ? lines.pop() : undefined;
			if (lines.length === 1 && lines[0] === empty) lines.length = 0;
			state.count = lines.length;
			const entries = expanded ? lines : lines.slice(0, previewSize);
			const footer: string[] = [];
			if (isPartial) footer.push(theme.fg("dim", search ? "SEARCHING…" : "LISTING…"));
			else if (!lines.length && !warnings.length)
				footer.push(theme.fg("muted", search ? "NO MATCHES" : "EMPTY DIRECTORY"));
			if (warnings.length) footer.push(theme.fg("warning", `TRUNCATED  ${notice ?? warnings.join(", ")}`));
			if (lines.length > previewSize) {
				const action = expanded ? "− COLLAPSE" : `+ ${lines.length - previewSize} MORE`;
				const key = context.keyText("app.tools.expand").toUpperCase();
				footer.push(theme.fg("success", action) + (key ? theme.fg("dim", `  ${key}`) : ""));
			}
			return layout((width) => [...grid(entries, width, theme), ...footer]);
		},
	};
}

function clean(text: string): string {
	return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, "");
}

function grid(entries: string[], width: number, theme: Theme): string[] {
	const column = Math.floor((width - 2) / 2);
	const paired = entries.length > 1 && entries.every((entry) => visibleWidth(entry) <= column);
	const values = entries.map((entry) => theme.fg(entry.endsWith("/") ? "accent" : "toolOutput", entry));
	if (!paired) return values;
	const rows: string[] = [];
	for (let i = 0; i < values.length; i += 2) {
		const left = values[i];
		const right = values[i + 1];
		rows.push(right ? left + " ".repeat(column + 2 - visibleWidth(left)) + right : left);
	}
	return rows;
}

function layout(rows: (width: number, count?: number) => string[], header?: GridState): Component {
	let cache: { width: number; count: number | undefined; lines: string[] } | undefined;
	return {
		invalidate() {
			cache = undefined;
		},
		render(width) {
			// A result can update the count after the call header has already rendered.
			const count = header?.count;
			if (cache?.width === width && cache.count === count) return cache.lines;
			const lines =
				width < 1
					? []
					: rows(width, count).flatMap((row) =>
							wrapTextWithAnsi(row, width).map((line) => truncateToWidth(line, width, "")),
						);
			cache = { width, count, lines };
			return lines;
		},
	};
}
