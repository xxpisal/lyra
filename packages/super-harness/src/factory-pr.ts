/** Ticket-to-PR runner: clean tree, issue branch, headless factory, then commit/push/PR. */

import { spawnSync } from "node:child_process";

export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
}

export type CommandRunner = (command: string, args: string[], cwd: string) => CommandResult;

export interface FactoryIssueRequest {
	issue: number;
	dryRun: boolean;
	noVerifyGate: boolean;
	passthrough: string[];
}

export interface FactoryPrOptions {
	issue: number;
	dryRun: boolean;
	cwd: string;
	run?: CommandRunner;
	runFactory?: (task: string) => number;
	log?: (message: string) => void;
	error?: (message: string) => void;
}

export function factoryIssueBranch(issue: number): string {
	return `factory/issue-${issue}`;
}

export function parseFactoryIssueArgs(args: readonly string[]): FactoryIssueRequest | undefined {
	const factoryIndex = args.indexOf("factory");
	if (factoryIndex < 0) return undefined;

	let issue: number | undefined;
	let dryRun = false;
	let noVerifyGate = false;
	const passthrough: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (i === factoryIndex) continue;
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		if (arg === "--no-verify-gate") {
			noVerifyGate = true;
			continue;
		}
		if (arg === "--issue") {
			const raw = args[++i];
			const parsed = Number(raw);
			if (!Number.isInteger(parsed) || parsed <= 0) return undefined;
			issue = parsed;
			continue;
		}
		if (arg.startsWith("--issue=")) {
			const parsed = Number(arg.slice("--issue=".length));
			if (!Number.isInteger(parsed) || parsed <= 0) return undefined;
			issue = parsed;
			continue;
		}
		passthrough.push(arg);
	}

	if (issue === undefined) return undefined;
	return { issue, dryRun, noVerifyGate, passthrough };
}

export function defaultCommandRunner(command: string, args: string[], cwd: string): CommandResult {
	const result = spawnSync(command, args, { cwd, encoding: "utf-8" });
	return {
		code: result.status ?? 1,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? (result.error ? result.error.message : ""),
	};
}

export function runFactoryIssuePr(options: FactoryPrOptions): number {
	const run = options.run ?? defaultCommandRunner;
	const log = options.log ?? console.log;
	const error = options.error ?? console.error;
	const branch = factoryIssueBranch(options.issue);

	const status = run("git", ["status", "--porcelain"], options.cwd);
	if (status.code !== 0) {
		error(status.stderr.trim() || "git status failed");
		return 1;
	}
	if (status.stdout.trim()) {
		error("Working tree is not clean. Commit or stash changes before running the factory.");
		return 1;
	}

	const viewed = run("gh", ["issue", "view", String(options.issue), "--json", "title,body"], options.cwd);
	if (viewed.code !== 0) {
		error(viewed.stderr.trim() || `Could not read issue #${options.issue}`);
		return 1;
	}

	let title = "";
	let body = "";
	try {
		const parsed = JSON.parse(viewed.stdout) as { title?: unknown; body?: unknown };
		title = typeof parsed.title === "string" ? parsed.title.trim() : "";
		body = typeof parsed.body === "string" ? parsed.body.trim() : "";
	} catch {
		error(`Could not parse issue #${options.issue}`);
		return 1;
	}
	if (!title) {
		error(`Issue #${options.issue} has no title`);
		return 1;
	}

	const task = body ? `${title}\n\n${body}` : title;
	log(`Issue #${options.issue}: ${title}`);
	log(`Branch: ${branch}`);

	if (options.dryRun) {
		log("Dry run: skipping branch, factory, commit, push, and pull request.");
		return 0;
	}

	const existing = run("git", ["rev-parse", "--verify", branch], options.cwd);
	if (existing.code === 0) {
		error(`Branch ${branch} already exists`);
		return 1;
	}

	const created = run("git", ["checkout", "-b", branch], options.cwd);
	if (created.code !== 0) {
		error(created.stderr.trim() || `Could not create ${branch}`);
		return 1;
	}

	const factoryCode = options.runFactory ? options.runFactory(task) : 1;
	if (factoryCode !== 0) {
		error(`Factory failed for issue #${options.issue}; not committing, pushing, or opening a pull request.`);
		return factoryCode;
	}

	const after = run("git", ["status", "--porcelain"], options.cwd);
	if (after.code !== 0) {
		error(after.stderr.trim() || "git status failed");
		return 1;
	}
	if (!after.stdout.trim()) {
		log("Factory passed with no file changes; skipping pull request.");
		return 0;
	}

	const added = run("git", ["add", "-A"], options.cwd);
	if (added.code !== 0) {
		error(added.stderr.trim() || "git add failed");
		return 1;
	}
	const committed = run("git", ["commit", "-m", `Fix #${options.issue}: ${title}`], options.cwd);
	if (committed.code !== 0) {
		error(committed.stderr.trim() || "git commit failed");
		return 1;
	}
	const pushed = run("git", ["push", "-u", "origin", branch], options.cwd);
	if (pushed.code !== 0) {
		error(pushed.stderr.trim() || "git push failed");
		return 1;
	}

	const pr = run(
		"gh",
		[
			"pr",
			"create",
			"--title",
			title,
			"--body",
			`Closes #${options.issue}\n\nAutomated factory run for issue #${options.issue}.`,
		],
		options.cwd,
	);
	if (pr.code !== 0) {
		error(pr.stderr.trim() || "gh pr create failed");
		return 1;
	}
	if (pr.stdout.trim()) log(pr.stdout.trim());
	return 0;
}
