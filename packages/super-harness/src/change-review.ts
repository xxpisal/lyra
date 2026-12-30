// Per-run working-tree review. Only paired, independently reproducible file mutations earn a restore point.
import { spawnSync } from "node:child_process";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type ExtensionAPI, type ExtensionCommandContext, generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import type { ToolActivityEvent } from "./activity.ts";
import { redactSecrets } from "./secrets.ts";

const MAX_BYTES = 32 * 1024;
const MAX_FILES = 32;
const ACCEPT = "Accept all";
const KEEP = "Keep";
const DISCARD = "Discard";

interface Snapshot {
	text: string;
	ino: bigint;
	dev: bigint;
	ctimeNs: bigint;
	mode: number;
}

interface Change {
	before: string | undefined;
	after: Snapshot;
}

type Entry =
	| { kind: "pending"; id: string; harnessId: string; tool: string; before: string | undefined; expected: string }
	| { kind: "verified"; change: Change }
	| { kind: "uncertain" };

interface Repository {
	root: string;
	head: string;
	ref: string;
}
interface Run extends Repository {
	cwd: string;

	entries: Map<string, Entry>;
	active: boolean;
	skipped: boolean;
}

export class ChangeReview {
	private run?: Run;
	private readonly history: { label: string; run: Run }[] = [];
	private sequence = 0;
	private generation = 0;
	private reviewing = false;

	private readonly onDiscard?: () => void;
	constructor(pi: ExtensionAPI, onDiscard?: () => void) {
		this.onDiscard = onDiscard;
		pi.registerCommand("changes", {
			description: "Review verified file changes from the last run",
			handler: (_, ctx) => this.open(this.run, ctx),
		});
	}

	async timeline(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const generation = this.generation;
		if (args.trim() || !ctx.hasUI || this.run?.active || !ctx.isIdle())
			return ctx.ui.notify("Use /timeline when idle in an interactive session.", "warning");
		const cwd = resolve(ctx.cwd);
		const runs = this.history.filter(({ run }) => run.cwd === cwd && hasChanges(run));
		if (!runs.length) return ctx.ui.notify("No agent edits recorded here this session.", "info");
		const label = await ctx.ui.select(
			"Agent runs · select a run to preview verified files",
			runs.map((item) => item.label),
		);
		const selected = runs.find((item) => item.label === label);
		if (selected && generation === this.generation && ctx.isIdle()) await this.open(selected.run, ctx);
	}

	private async open(run: Run | undefined, ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.hasUI || this.reviewing) return;
		if (!run || run.active || !matchesRepository(ctx.cwd, run)) {
			return ctx.ui.notify("No completed review for this repository.", "warning");
		}
		this.reviewing = true;
		try {
			await this.review(run, ctx);
		} catch {
			ctx.ui.notify("Review failed. Check the working file manually.", "warning");
		} finally {
			this.reviewing = false;
		}
	}

	clear(): void {
		this.generation++;
		this.history.length = 0;
		this.sequence = 0;
		this.run = undefined;
	}

	begin(cwd: string): void {
		this.generation++;
		const repo = repository(cwd);
		this.run = repo ? { ...repo, cwd: resolve(cwd), entries: new Map(), active: true, skipped: false } : undefined;
	}

	end(): void {
		if (!this.run?.active) return;
		this.run.active = false;
		for (const [path, entry] of this.run.entries) {
			if (entry.kind === "pending") this.run.entries.set(path, { kind: "uncertain" });
		}
		if (hasChanges(this.run)) {
			this.history.unshift({ label: `Run ${++this.sequence} · ${new Date().toISOString()}`, run: this.run });
			if (this.history.length > 8) this.history.pop();
		}
	}

	track(event: ToolActivityEvent): void {
		const run = this.run;
		if (!run?.active || (event.tool !== "write" && event.tool !== "edit")) return;
		const { id, harnessId, tool } = event;
		const pending = Array.from(run.entries).find(
			([, e]) => e.kind === "pending" && e.id === id && e.harnessId === harnessId && e.tool === tool,
		);
		if (event.kind === "end") {
			if (!pending || pending[1].kind !== "pending") return;
			const [path, call] = pending;
			const after = event.isError ? undefined : snapshot(run.root, path);
			run.entries.set(
				path,
				after && after.text === call.expected
					? { kind: "verified", change: { before: call.before, after } }
					: { kind: "uncertain" },
			);
			return;
		}
		if (pending) run.entries.set(pending[0], { kind: "uncertain" });
		const { args } = event;
		if (
			!args ||
			typeof args !== "object" ||
			!("path" in args) ||
			typeof args.path !== "string" ||
			!safePath(args.path)
		) {
			run.skipped = true;
			return;
		}
		const path = resolve(run.cwd, args.path);
		const prior = run.entries.get(path);
		if (!prior && run.entries.size >= MAX_FILES) {
			run.skipped = true;
			return;
		}
		run.entries.set(path, { kind: "uncertain" });
		if (pending || id.length > 512 || harnessId.length > 128 || (prior && prior.kind !== "verified")) return;
		const current = snapshot(run.root, path);
		if (current === null || (prior && !same(current, prior.change.after))) return;
		const expected = expectedText(tool, args, current?.text);
		if (expected === undefined || !safeText(expected)) return;
		run.entries.set(path, {
			kind: "pending",
			id,
			harnessId,
			tool,
			before: prior ? prior.change.before : current?.text,
			expected,
		});
	}

	private async review(run: Run, ctx: ExtensionCommandContext): Promise<void> {
		// A new run or session reset invalidates even a historical selection.
		const generation = this.generation;
		const { ui } = ctx;
		const files = new Map<string, Change>();
		for (const [path, entry] of run.entries) {
			if (entry.kind !== "verified") run.skipped = true;
			else if (entry.change.before !== entry.change.after.text) files.set(relative(run.root, path), entry.change);
		}
		if (run.skipped) ui.notify("Skipped unsafe, incomplete or uncertain changes. Review those manually.", "warning");
		if (!files.size) return ui.notify("No verified changes to review.", "info");
		const stale = () => ui.notify("Review is stale or unsafe. No action taken.", "warning");
		const fresh = (name: string, change: Change) => same(snapshot(run.root, join(run.root, name)), change.after);
		const selected = await ui.select("Review changes", [...files.keys(), ACCEPT]);
		if (!selected || this.generation !== generation) return;
		if (!matchesRepository(ctx.cwd, run)) return stale();
		if (selected === ACCEPT) {
			if (!(await ui.confirm(ACCEPT, `Keep all ${files.size} verified files without staging?`))) return;
			if (this.generation !== generation || !matchesRepository(ctx.cwd, run)) return stale();
			for (const [name, change] of files) if (!fresh(name, change)) return stale();
			run.entries.clear();
			return ui.notify("Accepted all verified files.", "info");
		}
		const change = files.get(selected);
		if (!change || !fresh(selected, change)) return stale();
		const { before, after } = change;
		const diff = generateUnifiedPatch(selected, before ?? "", after.text)
			.replaceAll("\r", "\\r")
			.split("\n");
		let page = 0;
		const pages = Math.ceil(diff.length / 10);
		while (this.generation === generation) {
			const actions = before === undefined ? [KEEP] : [KEEP, DISCARD];
			if (page > 0) actions.push("Previous page");
			if (page + 1 < pages) actions.unshift("Next page");
			const title = `${selected}${before === undefined ? " (new, keep only)" : ""} (${page + 1}/${pages})`;
			const lines = diff.slice(page * 10, page * 10 + 10).join("\n");
			const action = await ui.select(`${title}\n${lines}`, actions);
			if (action === "Next page") page++;
			else if (action === "Previous page") page--;
			else {
				if (action !== KEEP && action !== DISCARD) return;
				if (action === DISCARD && before === undefined) return;
				const message =
					action === KEEP
						? `Keep ${selected} without staging?`
						: `Restore ${selected} to its contents before the first tool change? Keep a local backup beside the file and clear older undo checkpoints.`;
				if (!(await ui.confirm(action, message))) return;
				if (this.generation !== generation || !matchesRepository(ctx.cwd, run) || !fresh(selected, change))
					return stale();
				const path = join(run.root, selected);
				if (action === DISCARD && before !== undefined) {
					if (!restore(run, path, before, after, ctx, this.onDiscard)) return;
				}
				run.entries.delete(path);
				return ui.notify(`${action === KEEP ? "Kept" : "Restored"} ${selected}.`, "info");
			}
		}
	}
}

function hasChanges(run: Run): boolean {
	for (const entry of run.entries.values()) {
		if (entry.kind === "verified" && entry.change.before !== entry.change.after.text) return true;
	}
	return false;
}

function matchesRepository(cwd: string, run: Run): boolean {
	const repo = repository(cwd);
	return repo?.root === run.root && repo.head === run.head && repo.ref === run.ref;
}
function repository(cwd: string): Repository | undefined {
	try {
		if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || realpathSync(cwd) !== resolve(cwd)) return;
		const result = spawnSync(
			"git",
			["--no-optional-locks", "rev-parse", "--show-toplevel", "--verify", "--quiet", "HEAD"],
			{
				cwd,
				encoding: "utf8",
				timeout: 2000,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		const [root, head = "", extra] = result.stdout.trimEnd().split("\n");
		if (
			extra !== undefined ||
			!isAbsolute(root) ||
			realpathSync(root) !== root ||
			!lstatSync(join(root, ".git")).isDirectory()
		)
			return;
		// Unborn branches have a symbolic HEAD but no commit. Detect branch switches at the same commit too.
		const ref = readFileSync(join(root, ".git", "HEAD"), "utf8");
		if (head ? result.status !== 0 : result.status !== 1 || !ref.startsWith("ref: refs/heads/")) return;
		return { root, head, ref };
	} catch {
		return;
	}
}

function safePath(path: string): boolean {
	return (
		path.length > 0 &&
		path.length <= 1024 &&
		path !== ACCEPT &&
		!path.startsWith("~") &&
		!/[?@#=:\\]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|\.env|\.(?:npmrc|netrc|pypirc|ssh)\b|auth\.json|lyra-accounts|credentials|secret|\.(?:pem|key|p12)$/iu.test(
			path,
		) &&
		!path.split("/").some((part) => part === ".." || part.toLowerCase() === ".git") &&
		!redactSecrets(path).redacted
	);
}

function safeText(text: string): boolean {
	return (
		text.length <= MAX_BYTES &&
		Buffer.byteLength(text) <= MAX_BYTES &&
		text.isWellFormed() &&
		text.split("\n", 502).length <= 501 &&
		!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replace(/\r\n|[\n\t]/g, "")) &&
		!/PRIVATE KEY-----|(?:password|secret|token|api[_-]?key|authorization)["']?\s*[:=]|bearer\s/i.test(text) &&
		!redactSecrets(text).redacted
	);
}

function expectedText(tool: string, args: object, original?: string): string | undefined {
	if (tool === "write") return "content" in args && typeof args.content === "string" ? args.content : undefined;
	if (original === undefined) return;
	const edits: unknown = "edits" in args ? args.edits : [args];
	if (!Array.isArray(edits) || !edits.length || edits.length > 32) return;
	const replacements: { start: number; end: number; text: string }[] = [];
	for (const edit of edits) {
		if (!edit || typeof edit.oldText !== "string" || typeof edit.newText !== "string") return;
		const { oldText, newText }: { oldText: string; newText: string } = edit;
		if (!oldText || oldText.length > MAX_BYTES || newText.length > MAX_BYTES) return;
		const start = original.indexOf(oldText);
		if (start < 0 || start !== original.lastIndexOf(oldText)) return;
		replacements.push({ start, end: start + oldText.length, text: newText });
	}
	let result = original;
	let boundary = original.length;
	for (const { start, end, text } of replacements.sort((a, b) => b.start - a.start)) {
		if (end > boundary) return;
		result = result.slice(0, start) + text + result.slice(end);
		if (result.length > MAX_BYTES) return;
		boundary = start;
	}
	return result;
}

// Missing leaf (undefined) is distinct from unsafe or unreadable (null). Never infer absence from a read failure.
function snapshot(root: string, path: string): Snapshot | null | undefined {
	try {
		const name = relative(root, path);
		if (isAbsolute(name) || !safePath(name)) return null;
		let parent = root;
		for (const part of name.split(sep).slice(0, -1)) {
			parent = join(parent, part);
			if (!lstatSync(parent).isDirectory() || lstatSync(join(parent, ".git"), { throwIfNoEntry: false }))
				return null;
		}
		if (realpathSync(parent) !== parent) return null;
		const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
		if (!stat) return undefined;
		if (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_BYTES) return null;
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const data = Buffer.alloc(Number(stat.size) + 1);
			if (readSync(fd, data) !== Number(stat.size)) return null;
			const { ino, dev, ctimeNs, mode } = fstatSync(fd, { bigint: true });
			if (ino !== stat.ino || dev !== stat.dev || ctimeNs !== stat.ctimeNs) return null;
			const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(data.subarray(0, -1));
			return safeText(text) ? { text, ino, dev, ctimeNs, mode: Number(mode) } : null;
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

function same(current: Snapshot | null | undefined, after: Snapshot): boolean {
	return current?.ctimeNs === after.ctimeNs && sameCaptured(current, after);
}

// Moving a file may change ctime without changing identity or contents.
function sameCaptured(current: Snapshot | null | undefined, after: Snapshot): boolean {
	return (
		current?.dev === after.dev &&
		current.ino === after.ino &&
		current.mode === after.mode &&
		current.text === after.text
	);
}

function restore(
	run: Run,
	path: string,
	before: string,
	after: Snapshot,
	ctx: ExtensionCommandContext,
	onDiscard?: () => void,
): boolean {
	const dir = mkdtempSync(join(dirname(path), ".review-"));
	const probe = join(dir, "probe");
	const backup = join(dir, "backup");
	const backupName = relative(run.root, backup);
	const dirName = relative(run.root, dir);
	// Test rollback on this filesystem without changing the working file's ctime. Retain both
	// names: even a checked unlink could delete a replacement between the check and unlink.
	try {
		writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
		linkSync(probe, join(dir, "probe-link"));
		if (lstatSync(probe).nlink !== 2) throw new Error("Hard links unavailable");
	} catch {
		ctx.ui.notify(`Hard-link preflight failed. No restore attempted. Check ${dirName} manually.`, "warning");
		return false;
	}
	try {
		if (snapshot(run.root, backup) !== undefined || !same(snapshot(run.root, path), after)) {
			ctx.ui.notify(`Review is stale or unsafe. No restore attempted. Check ${dirName} manually.`, "warning");
			return false;
		}
		renameSync(path, backup);
	} catch {
		ctx.ui.notify(`Capture failed. Check ${relative(run.root, path)} and ${dirName} manually.`, "warning");
		return false;
	}

	let published = false;
	try {
		onDiscard?.();
		if (matchesRepository(run.cwd, run) && sameCaptured(snapshot(run.root, backup), after)) {
			published = publish(run.root, path, before, after.mode);
		}
	} catch {
		// Attempt exclusive recovery below. Never remove a partial write or a concurrent replacement.
	}
	if (published) {
		ctx.ui.notify(`Kept the previous file at ${backupName}. Remove ${dirName} after review.`, "info");
		return true;
	}
	try {
		if (!snapshot(run.root, backup)) throw new Error("Unsafe backup");
		linkSync(backup, path);
	} catch {
		ctx.ui.notify(
			`Restore conflict. Check ${relative(run.root, path)} and backup ${backupName} manually.`,
			"warning",
		);
		return false;
	}
	ctx.ui.notify(
		`Review is stale. Recovered the working file. ${backupName} is a hard link to it. Remove the backup link before reviewing again.`,
		"warning",
	);
	return false;
}

function publish(root: string, path: string, text: string, permissions: number): boolean {
	// Claim only a vacant name. Keep the new inode private until written, and single-linked
	// so a future review can snapshot it without having to unlink a staging file.
	const fd = openSync(path, "wx", 0o000);
	try {
		writeFileSync(fd, text);
		fchmodSync(fd, permissions & 0o777);
		const { ino, dev, ctimeNs, mode } = fstatSync(fd, { bigint: true });
		return same(snapshot(root, path), { text, ino, dev, ctimeNs, mode: Number(mode) });
	} finally {
		closeSync(fd);
	}
}
