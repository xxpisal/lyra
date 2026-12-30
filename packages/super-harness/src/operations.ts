// Session-local change history, opt-in check alerts and read-only PR drafts.
import { type SpawnSyncOptionsWithStringEncoding, spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChangeReview } from "./change-review.ts";
import { redactSecrets } from "./secrets.ts";
import type { registerSubscriptions } from "./subscriptions.ts";

export interface OperationsDependencies {
	review: ChangeReview;
	subscriptions: ReturnType<typeof registerSubscriptions>;
}

/** Share the session's verified edits and alert controls with /changes and /subscribe. */
export function registerOperations(pi: ExtensionAPI, { review, subscriptions }: OperationsDependencies): void {
	pi.registerCommand("timeline", {
		description: "Preview recent agent edits; Discard restores one verified file after confirmation",
		handler: (args, ctx) => review.timeline(args, ctx),
	});
	pi.registerCommand("watch", {
		description: "Session test failure alerts: /watch checks | ci (also local CI events) | status | review | stop",
		handler: subscriptions.watch,
	});
	registerDraft(pi);
}

function registerDraft(pi: ExtensionAPI): void {
	const evidence: string[] = [];
	let cwd: string | undefined;
	function reset() {
		evidence.length = 0;
		cwd = undefined;
	}
	pi.on("session_start", reset);
	pi.on("session_shutdown", reset);
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "bash" && event.toolName !== "powershell") return;
		const command = event.input.command;
		if (typeof command !== "string") return;
		// Keep only a recognized runner and the observed exit outcome, never arguments or logs.
		const input = command.trimStart();
		const runner = /^node \S*vitest\/dist\/cli\.js(?:\s|$)/.test(input)
			? "vitest"
			: /^(?:(?:npm|pnpm|bun|yarn) (?:run )?test|node --test|cargo test|go test|(?:npx )?(?:vitest|jest)|(?:python3? -m )?pytest|\.\/test\.sh)(?=\s|$)/.exec(
					input,
				)?.[0];
		if (!runner) return;
		if (ctx.cwd !== cwd) reset();
		cwd = ctx.cwd;
		evidence.push(`- ${runner}: shell ${event.isError ? "failed" : "succeeded"}`);
		if (evidence.length > 8) evidence.shift();
	});
	pi.registerCommand("pr", {
		description: "Draft a local PR summary from Git status and observed test results; never publish",
		async handler(args, ctx) {
			if (args.trim() && args.trim() !== "draft") return ctx.ui.notify("Usage: /pr draft (local only)", "warning");
			const changes = status(ctx.cwd);
			if (!changes) return ctx.ui.notify("Local Git status unavailable. No draft created.", "warning");
			if (!changes.length) return ctx.ui.notify("No staged, unstaged or untracked changes to draft.", "info");
			const files = changes.slice(0, 40).map((entry) => {
				const path = entry.slice(3);
				const hidden =
					path.length > 180 ||
					/[^\w ./-]|\.env|credential|secret|\.pem$|\.key$/i.test(path) ||
					redactSecrets(path).redacted;
				return `- \`${entry.slice(0, 2)}\` \`${hidden ? "[path withheld]" : path}\``;
			});
			if (changes.length > files.length) files.push(`- ${changes.length - files.length} more paths omitted`);
			const risks = [
				"Review unrelated edits and rerun checks against the final diff. Session results may be stale.",
			];
			if (changes.some((entry) => entry.slice(0, 2).includes("D")))
				risks.push("Check deletions for broken references.");
			if (changes.some((entry) => entry.startsWith("??")))
				risks.push("Review untracked files for sensitive data before inclusion.");
			ctx.ui.notify(
				[
					`# Local PR draft: update ${changes.length} working-tree paths`,
					"## Changes (Git index / worktree; ?? untracked)",
					...files,
					"## Test evidence (recent session commands)",
					cwd === ctx.cwd && evidence.length ? evidence.join("\n") : "No test results observed.",
					"## Risks",
					...risks,
				].join("\n"),
				"info",
			);
		},
	});
}

function status(cwd: string): string[] | undefined {
	if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE) return;
	const options: SpawnSyncOptionsWithStringEncoding = {
		cwd,
		encoding: "utf8",
		timeout: 3000,
		maxBuffer: 256 * 1024,
		stdio: ["ignore", "pipe", "ignore"],
		env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
	};
	// Even status can start arbitrary clean/process filters. Fail closed when a path needs one.
	const config = spawnSync(
		"git",
		["config", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$"],
		options,
	);
	if (config.error || (config.status !== 0 && config.status !== 1)) return;
	const filters: string[] = [];
	for (const key of config.stdout.split("\0").filter(Boolean)) {
		if (!/^filter\.[\w.-]+\.(clean|process)$/.test(key)) return;
		filters.push("-c", `${key}=`, "-c", `${key.slice(0, key.lastIndexOf("."))}.required=true`);
	}
	const result = spawnSync(
		"git",
		[
			"--no-optional-locks",
			...filters,
			"-c",
			"core.fsmonitor=false",
			"status",
			"--porcelain=v1",
			"-z",
			"--no-renames",
			"--untracked-files=all",
			"--ignore-submodules=dirty",
		],
		options,
	);
	if (result.status !== 0 || result.error) return;
	return result.stdout.split("\0").filter(Boolean);
}
