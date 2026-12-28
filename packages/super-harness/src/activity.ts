// In-memory activity for one nested harness TUI render; never retain tool arguments or results.
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { redactSecrets } from "./secrets.ts";

export type ToolActivityEvent =
	| { kind: "start"; id: string; harnessId: string; tool: string; args: unknown }
	| { kind: "end"; id: string; harnessId: string; tool: string; isError: boolean; result: unknown };

interface Row {
	id: string;
	harnessId: string;
	tool: string;
	name: string;
	path: string | null;
	started: number;
	end?: { elapsed: number; isError: boolean; diff: string[] };
}

const MAX_ROWS = 20;
const COLLAPSED_ROWS = 3;
const FILE_TOOLS = new Set(["read", "edit", "write", "ls", "grep", "find"]);

// Classify only the leading command, never arbitrary words in arguments or shell output.
export function activityName(tool: string, args: unknown): string {
	if (/^(?:mcp(?:__|_|$)|(?:list|read)_mcp_)/.test(tool)) return "MCP";
	if (/^(?:browser|playwright)(?:_|$)/.test(tool)) return "Browser";
	if (tool === "run_swarm") return "Swarm";
	if (tool === "check_statechart") return "Analyze";
	if (tool !== "bash" || !args || typeof args !== "object" || !("command" in args) || typeof args.command !== "string")
		return tool;
	const command = args.command.trimStart();
	if (/^(?:npm[ \t]+(?:run[ \t]+)?test|node[ \t]+--test|cargo[ \t]+test)(?:\s|$)/.test(command)) return "Test";
	if (/^(?:npm[ \t]+run[ \t]+build|cargo[ \t]+build)(?:\s|$)/.test(command)) return "Build";
	if (/^(?:npm[ \t]+run[ \t]+bench(?:mark)?|cargo[ \t]+bench)(?:\s|$)/.test(command)) return "Benchmark";
	return tool;
}

export class ToolActivity {
	protected readonly rows: Row[] = [];

	record(event: ToolActivityEvent): void {
		const { id, harnessId, tool } = event;
		if (id.length > 512 || harnessId.length > 128 || tool.length > 128) return;
		const row = this.rows.find((item) => item.id === id && item.harnessId === harnessId && item.tool === tool);
		if (event.kind === "start") {
			if (row) return;
			if (this.rows.length === MAX_ROWS) this.rows.shift();
			const name = activityName(tool, event.args);
			this.rows.push({ id, harnessId, tool, name, path: safePath(tool, event.args), started: Date.now() });
		} else if (row && !row.end) {
			row.end = {
				elapsed: Date.now() - row.started,
				isError: event.isError,
				diff: tool === "edit" && !event.isError && row.path !== null ? editDiff(event.result) : [],
			};
		}
	}

	// Lyra's existing work timer requests TUI frames; no timer or tool updates per row.
	live(theme: Theme, expanded: boolean, harnessId: string) {
		const text = new Text("", 0, 0);
		const working = theme.fg("accent", `${safeText(harnessId, 32)} › working`);
		return {
			invalidate: () => text.invalidate(),
			render: (width: number) => {
				const rows = this.render(theme, expanded, false);
				text.setText(rows ? `${rows}\n${working}` : working);
				return text.render(width);
			},
		};
	}

	render(theme: Theme, expanded: boolean, finished: boolean): string {
		const lines: string[] = [];
		const now = Date.now();
		for (const row of expanded ? this.rows : this.rows.slice(-COLLAPSED_ROWS)) {
			const { end } = row;
			const status = end
				? end.isError
					? theme.fg("error", "error")
					: theme.fg("success", "done")
				: finished
					? theme.fg("muted", "interrupted")
					: theme.fg("accent", "running");
			const elapsed = Math.max(0, end?.elapsed ?? now - row.started);
			const duration = elapsed < 1000 ? `${elapsed}ms` : `${(elapsed / 1000).toFixed(1)}s`;
			const path = row.path ? ` ${theme.fg("muted", row.path)}` : "";
			const timing = finished && !end ? "" : ` ${theme.fg("dim", duration)}`;
			const label = `${safeText(row.harnessId, 32)} › ${safeText(row.name, 32)}`;
			lines.push(`  ${theme.fg("toolTitle", label)}${path}  ${status}${timing}`);
			if (expanded && end) lines.push(...this.diffLines(theme, end.diff));
		}
		return lines.join("\n");
	}

	protected diffLines(theme: Theme, diff: string[]): string[] {
		return diff.map((line) => `    ${theme.fg(line.startsWith("+") ? "toolDiffAdded" : "toolDiffRemoved", line)}`);
	}
}

function safeText(value: string, limit: number): string {
	const clean = stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
	const { text } = redactSecrets(clean);
	return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

// A sensitive path also suppresses the edit preview, even for unlabelled values.
function safePath(tool: string, args: unknown): string | null {
	if (!FILE_TOOLS.has(tool) || !args || typeof args !== "object" || !("path" in args)) return null;
	const { path } = args;
	if (typeof path !== "string" || !path) return null;
	if (
		path.length > 1024 ||
		/[?@#=\p{Cc}\p{Cf}]|:\/\/|\.env(?:rc)?\b|\.(?:npmrc|netrc|pypirc|ssh)\b|auth\.json|lyra-accounts|credentials|secrets?\b|\.pem$|\.key$/iu.test(
			path,
		)
	) {
		return null;
	}
	return safeText(path, 72);
}

function editDiff(result: unknown): string[] {
	if (!result || typeof result !== "object" || !("details" in result)) return [];
	const { details } = result;
	if (!details || typeof details !== "object" || !("diff" in details) || typeof details.diff !== "string") return [];
	// Pi prefixes changes with a sign, a space-padded line number, then a space.
	const prefix = details.diff.slice(0, 8192);
	const preview = prefix.length === details.diff.length ? prefix : prefix.slice(0, prefix.lastIndexOf("\n") + 1);
	if (/PRIVATE KEY-----/.test(preview)) return [];
	const lines: string[] = [];
	for (const line of preview.split("\n")) {
		if (!/^[+-] *\d+ /.test(line)) continue;
		const text = safeText(line, 120);
		if (/password|secret|token|api[_-]?key|authorization|bearer\s/i.test(text)) continue;
		lines.push(text);
		if (lines.length === 6) break;
	}
	return lines;
}
