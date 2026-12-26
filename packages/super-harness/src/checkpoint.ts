/** Lightweight git working-tree checkpoints (`git stash create`) and one-command `/undo` restore. */

import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { resolve } from "node:path";

export interface GitCheckpoint {
	id: string;
	label: string;
	/** Commit or dangling stash hash capturing tracked file contents before the edit. */
	ref: string;
	/** Relative paths of untracked files that already existed before the checkpoint. */
	untrackedBefore: readonly string[];
	createdAt: number;
}

export type RestoreCheckpointResult =
	| { kind: "empty" }
	| { kind: "restored"; checkpoint: GitCheckpoint; removedUntracked: string[] }
	| { kind: "error"; message: string };

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	const res = spawnSync("git", args, { cwd, encoding: "utf-8", timeout: 5000 });
	return {
		ok: res.status === 0,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? (res.error ? res.error.message : ""),
	};
}

function listUntrackedFiles(cwd: string): string[] {
	const res = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]);
	if (!res.ok) return [];
	return res.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

/** In-memory stack of lightweight git checkpoints for instant `/undo` without touching `git stash list` or HEAD. */
export class CheckpointManager {
	private readonly stack: GitCheckpoint[] = [];
	private readonly maxEntries: number;
	private seq = 0;

	constructor(maxEntries = 20) {
		this.maxEntries = maxEntries;
	}

	/** Create a lightweight snapshot before a mutating edit. Returns `undefined` if `cwd` is not a git repo with HEAD. */
	create(cwd: string, label: string): GitCheckpoint | undefined {
		const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
		if (!inside.ok || inside.stdout.trim() !== "true") {
			return undefined;
		}

		const headRes = runGit(cwd, ["rev-parse", "HEAD"]);
		if (!headRes.ok || !headRes.stdout.trim()) {
			return undefined;
		}
		const headHash = headRes.stdout.trim();

		// `git stash create` returns a dangling commit hash when tracked files are dirty, or empty string when clean.
		const stashRes = runGit(cwd, ["stash", "create"]);
		const ref = stashRes.ok && stashRes.stdout.trim() ? stashRes.stdout.trim() : headHash;
		const untrackedBefore = listUntrackedFiles(cwd);

		this.seq += 1;
		const checkpoint: GitCheckpoint = {
			id: `cp-${this.seq}`,
			label,
			ref,
			untrackedBefore,
			createdAt: Date.now(),
		};

		this.stack.push(checkpoint);
		if (this.stack.length > this.maxEntries) {
			this.stack.shift();
		}
		return checkpoint;
	}

	/** Restore the most recent checkpoint: reverts tracked files to `checkpoint.ref` and removes newly created untracked files. */
	undoLatest(cwd: string): RestoreCheckpointResult {
		const checkpoint = this.stack.pop();
		if (!checkpoint) {
			return { kind: "empty" };
		}

		const checkoutRes = runGit(cwd, ["checkout", checkpoint.ref, "--", "."]);
		if (!checkoutRes.ok) {
			return {
				kind: "error",
				message: `Failed to restore checkpoint "${checkpoint.label}": ${checkoutRes.stderr.trim() || "git checkout failed"}`,
			};
		}

		// Also remove any newly created untracked files that were not present when the checkpoint was taken.
		const beforeSet = new Set(checkpoint.untrackedBefore);
		const currentUntracked = listUntrackedFiles(cwd);
		const removedUntracked: string[] = [];
		for (const relPath of currentUntracked) {
			if (beforeSet.has(relPath)) continue;
			try {
				rmSync(resolve(cwd, relPath), { force: true });
				removedUntracked.push(relPath);
			} catch {
				// Best-effort cleanup of newly created untracked file.
			}
		}

		return { kind: "restored", checkpoint, removedUntracked };
	}

	/** Return the number of available undo checkpoints. */
	size(): number {
		return this.stack.length;
	}

	/** Return all stored checkpoints (oldest first). */
	list(): readonly GitCheckpoint[] {
		return [...this.stack];
	}
}
