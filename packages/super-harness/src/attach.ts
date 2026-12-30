// Interactive file attachment command (/attach [query|path]) inserting @path into the Lyra composer.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isPathInsideWorkspace } from "./guardrails.ts";

const MAX_FILES = 200;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".next", "target", ".cache"]);

/** List candidate workspace-relative files safely for interactive attachment. */
export function listAttachableFiles(cwd: string, query = "", maxFiles = MAX_FILES): string[] {
	let files: string[] = [];
	try {
		const raw = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		});
		files = raw
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
	} catch {
		files = walkWorkspaceFiles(cwd, cwd, maxFiles * 2);
	}

	const filter = query.trim().toLowerCase();
	const filtered = filter ? files.filter((f) => f.toLowerCase().includes(filter)) : files;
	return filtered.slice(0, maxFiles);
}

function walkWorkspaceFiles(root: string, dir: string, limit: number, out: string[] = []): string[] {
	if (out.length >= limit) return out;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return out;
	}
	for (const name of entries) {
		if (out.length >= limit) break;
		if (SKIP_DIRS.has(name)) continue;
		const full = join(dir, name);
		try {
			const stat = lstatSync(full);
			if (stat.isSymbolicLink()) continue;
			if (stat.isDirectory()) {
				walkWorkspaceFiles(root, full, limit, out);
			} else if (stat.isFile()) {
				out.push(relative(root, full));
			}
		} catch {
			// Ignore unreadable entries.
		}
	}
	return out;
}

/** Append an `@path` file reference onto an existing composer draft without duplicating it. */
export function appendFileAttachment(draft: string, relPath: string): string {
	const token = `@${relPath}`;
	if (draft.split(/\s+/).includes(token)) return draft;
	const trimmed = draft.trimEnd();
	return trimmed ? `${trimmed} ${token} ` : `${token} `;
}

/** Register `/attach [query|path]` for picking and attaching workspace files into the composer. */
export function registerAttachCommand(pi: ExtensionAPI): void {
	pi.registerCommand("attach", {
		description: "Pick and attach a workspace file (@path) into the prompt composer (/attach [query|path])",
		async handler(args, ctx) {
			const query = args.trim();
			let selected: string | undefined;

			if (query) {
				const candidate = resolve(ctx.cwd, query);
				if (isPathInsideWorkspace(candidate, ctx.cwd) && existsSync(candidate)) {
					try {
						if (lstatSync(candidate).isFile()) {
							selected = relative(ctx.cwd, candidate);
						}
					} catch {
						// Fall through to picker.
					}
				}
			}

			if (!selected) {
				if (!ctx.hasUI) {
					return ctx.ui.notify(
						"File picker requires an interactive session. Pass an exact file path: /attach <path>",
						"warning",
					);
				}
				const files = listAttachableFiles(ctx.cwd, query);
				if (files.length === 0) {
					return ctx.ui.notify(
						query ? `No workspace files matched "${query}".` : "No attachable files found in workspace.",
						"info",
					);
				}
				selected = await ctx.ui.select("ATTACH FILE (@PATH)", files);
				if (!selected) return;
			}

			if (!isPathInsideWorkspace(resolve(ctx.cwd, selected), ctx.cwd)) {
				return ctx.ui.notify(`Refusing to attach file outside workspace: ${selected}`, "warning");
			}

			const current = ctx.ui.getEditorText?.() ?? "";
			const next = appendFileAttachment(current, selected);
			if (ctx.hasUI && ctx.mode === "tui") {
				ctx.ui.setEditorText(next);
			}
			ctx.ui.notify(`Attached @${selected}`, "info");
		},
	});
}
