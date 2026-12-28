import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface UpdateCommandResult {
	status: number;
	stdout: string;
	stderr: string;
}

export type RunCommandFn = (cmd: string, args: string[], cwd: string) => UpdateCommandResult;

export interface LyraUpdateOptions {
	/** Root directory of the Lyra git checkout. Defaults to resolving from `import.meta.dirname`. */
	repoDir?: string;
	/** Always reinstall npm dependencies and hydrate model data even if lockfiles did not change. */
	full?: boolean;
	/** Injectable command runner for tests. */
	runCommand?: RunCommandFn;
	/** Injectable logger for stdout output. */
	log?: (message: string) => void;
}

export type LyraUpdateOutcome =
	| { kind: "already_up_to_date"; version: string; repoDir: string }
	| {
			kind: "updated";
			fromVersion: string;
			toVersion: string;
			repoDir: string;
			installedDeps: boolean;
			hydratedModels: boolean;
	  }
	| { kind: "error"; message: string };

function defaultRunCommand(cmd: string, args: string[], cwd: string): UpdateCommandResult {
	const res = spawnSync(cmd, args, {
		cwd,
		encoding: "utf-8",
		shell: process.platform === "win32" && cmd === "npm",
	});
	return {
		status: res.status ?? 1,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? (res.error ? res.error.message : ""),
	};
}

function readPackageVersion(repoDir: string): string {
	const pkgPath = join(repoDir, "packages", "super-harness", "package.json");
	if (!existsSync(pkgPath)) return "unknown";
	try {
		const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown };
		return typeof parsed.version === "string" ? parsed.version : "unknown";
	} catch {
		return "unknown";
	}
}

/**
 * Drop a local `package-lock.json` rewrite so `git pull --ff-only` can proceed.
 * `git diff --quiet` is a trust boundary: exit 1 means the worktree differs from HEAD.
 */
function restorePackageLock(
	run: RunCommandFn,
	repoDir: string,
	log: (message: string) => void,
): LyraUpdateOutcome | undefined {
	const lockDiff = run("git", ["diff", "--quiet", "HEAD", "--", "package-lock.json"], repoDir);
	if (lockDiff.status === 0) return undefined;
	if (lockDiff.status !== 1) {
		const detail = lockDiff.stderr.trim() || lockDiff.stdout.trim();
		return { kind: "error", message: `Failed to check package-lock.json: ${detail}` };
	}
	log("Discarding local package-lock.json changes so the update can fast-forward.");
	const restore = run("git", ["checkout", "HEAD", "--", "package-lock.json"], repoDir);
	if (restore.status !== 0) {
		const detail = restore.stderr.trim() || restore.stdout.trim();
		return { kind: "error", message: `Failed to restore package-lock.json: ${detail}` };
	}
	return undefined;
}

/** Resolve the Lyra repository root directory from `LYRA_HOME` or this module's location. */
export function resolveLyraRepoDir(): string {
	const fromHere = resolve(import.meta.dirname, "..", "..", "..");
	if (existsSync(join(fromHere, ".git"))) {
		return fromHere;
	}
	if (process.env.LYRA_HOME && existsSync(join(process.env.LYRA_HOME, ".git"))) {
		return process.env.LYRA_HOME;
	}
	return fromHere;
}

/**
 * Update a local Lyra checkout via `git pull --ff-only`, reinstalling dependencies
 * and re-hydrating model data only when relevant files changed (or when `full` is set).
 * Local `package-lock.json` drift from npm is discarded; other local edits still block the pull.
 */
export function runLyraUpdate(options: LyraUpdateOptions = {}): LyraUpdateOutcome {
	const repoDir = options.repoDir ?? resolveLyraRepoDir();
	const run = options.runCommand ?? defaultRunCommand;
	const log = options.log ?? ((msg: string) => console.log(msg));

	if (!existsSync(join(repoDir, ".git"))) {
		return {
			kind: "error",
			message: `Not a git checkout at ${repoDir}. Re-run the installer to update Lyra.`,
		};
	}

	const fromVersion = readPackageVersion(repoDir);
	const oldHeadRes = run("git", ["rev-parse", "HEAD"], repoDir);
	if (oldHeadRes.status !== 0) {
		return { kind: "error", message: `Failed to read current git HEAD: ${oldHeadRes.stderr.trim()}` };
	}
	const oldHead = oldHeadRes.stdout.trim();

	log(`Updating Lyra in ${repoDir}...`);
	const restored = restorePackageLock(run, repoDir, log);
	if (restored) return restored;

	const pullRes = run("git", ["pull", "--ff-only"], repoDir);
	if (pullRes.status !== 0) {
		const detail = pullRes.stderr.trim() || pullRes.stdout.trim();
		return {
			kind: "error",
			message: `git pull --ff-only failed: ${detail}`,
		};
	}

	const newHeadRes = run("git", ["rev-parse", "HEAD"], repoDir);
	const newHead = newHeadRes.status === 0 ? newHeadRes.stdout.trim() : "";

	if (oldHead && newHead && oldHead === newHead && !options.full) {
		log(`Lyra is already up to date (v${fromVersion}).`);
		return { kind: "already_up_to_date", version: fromVersion, repoDir };
	}

	const changedFiles =
		oldHead && newHead && oldHead !== newHead
			? run("git", ["diff", "--name-only", oldHead, newHead], repoDir)
					.stdout.split("\n")
					.map((line) => line.trim())
					.filter(Boolean)
			: [];

	const needsInstall =
		Boolean(options.full) ||
		changedFiles.some((f) => f === "package-lock.json" || f === "package.json" || f.endsWith("/package.json"));
	const modelDataDir = join(repoDir, "packages", "ai", "src", "providers", "data");
	const needsHydrate =
		Boolean(options.full) ||
		!existsSync(modelDataDir) ||
		changedFiles.some((f) => f.startsWith("packages/ai/catalog/"));

	if (needsInstall) {
		log("Installing updated dependencies...");
		const installRes = run("npm", ["ci", "--ignore-scripts"], repoDir);
		if (installRes.status !== 0) {
			return {
				kind: "error",
				message: `npm install failed: ${installRes.stderr.trim() || installRes.stdout.trim()}`,
			};
		}
	}

	if (needsHydrate) {
		log("Hydrating provider model data...");
		const hydrateRes = run("npm", ["--prefix", "packages/ai", "run", "hydrate-model-data"], repoDir);
		if (hydrateRes.status !== 0) {
			return {
				kind: "error",
				message: `Model data hydration failed: ${hydrateRes.stderr.trim() || hydrateRes.stdout.trim()}`,
			};
		}
	}

	const toVersion = readPackageVersion(repoDir);
	if (fromVersion !== toVersion) {
		log(`Updated Lyra: v${fromVersion} -> v${toVersion}`);
	} else {
		log(`Updated Lyra (v${toVersion}).`);
	}

	return {
		kind: "updated",
		fromVersion,
		toVersion,
		repoDir,
		installedDeps: needsInstall,
		hydratedModels: needsHydrate,
	};
}
