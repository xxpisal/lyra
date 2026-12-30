// Session-local, explicitly confirmed missions over a fixed set of independent board tasks.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { checkRequestBudget } from "../guardrails.ts";
import { hasDurableRecovery } from "../recovery.ts";
import { redactSecrets } from "../secrets.ts";
import { ready } from "./board.ts";
import { createExecutor, resolveDestinations } from "./execute.ts";
import type { RegisterFlowOptions } from "./index.ts";
import {
	collectPreconditionBlockers,
	dispatchWave,
	formatBatchTask,
	resolvePolicyLimit,
	sameBatch,
} from "./nightshift.ts";
import { captureBranch, liveBatches, load, save, type Task } from "./state.ts";

const usage = [
	"/autopilot on [goal] | workers 1-8 | duration 1m-24h | preview [1-8] | run [1-8]",
	"/autopilot status | pause | resume | stop | off · /mission for live board status",
	"/ghost preview [1-8] | run [1-8] | status | pause | resume | stop (same isolated mission)",
].join("\n");

type Mission = {
	controller: AbortController;
	phase: "preflight" | "running" | "paused" | "stopping";
	tasks: Task[];
	completed: number;
	deadline?: number;
	wake?: () => void;
	off?: () => void;
};

/** Register one shared background controller. Neither session restore nor mode changes dispatch work. */
export function registerAutopilot(pi: ExtensionAPI, options: RegisterFlowOptions): void {
	let workers = 1;
	let minutes = 30;
	let mission: Mission | undefined;
	let last = "idle";
	let pending: Promise<void> | undefined;

	function stop(reason: string) {
		if (!mission) return;
		if (reason !== "stopped by user") mission.off = undefined;
		mission.phase = "stopping";
		mission.controller.abort(reason);
		mission.wake?.();
	}

	pi.on?.("session_shutdown", async () => {
		stop("session ended");
		await pending;
	});
	pi.on?.("session_tree", () => stop("branch changed"));
	pi.on?.("agent_start", () => stop("foreground turn started"));
	pi.on?.("session_start", () => {
		stop("session changed");
		workers = 1;
		minutes = 30;
		last = "idle";
	});

	function status(ctx: ExtensionCommandContext) {
		const flow = load(ctx);
		const progress = mission
			? `${mission.phase} · ${mission.completed}/${mission.tasks.length} reviewed${mission.deadline ? ` · ${Math.max(0, Math.ceil((mission.deadline - Date.now()) / 1000))}s left` : ""}`
			: last;
		ctx.ui.notify(
			[
				`Mission: ${progress} | workers ${workers} | duration ${minutes}m | ${flow.mode} | ${flow.archived ? "archived" : flow.approved ? "approved" : "unapproved"}`,
				...flow.tasks.map((task) => `${task.id}: ${task.status} · ${task.title}`),
				"No automatic acceptance or merge. Inspect /board and /workspaces list.",
			].join("\n"),
			"info",
		);
	}

	async function command(raw: string, ctx: ExtensionCommandContext) {
		const arg = raw.trim();
		if (!arg || arg === "status") return status(ctx);
		if (arg === "help") return ctx.ui.notify(usage, "info");
		if (arg === "stop" || arg === "off") {
			stop("stopped by user");
			if (arg === "off" && mission) {
				const session = ctx.sessionManager.getSessionId();
				const leaf = ctx.sessionManager.getLeafId();
				mission.off = () => {
					if (
						session !== ctx.sessionManager.getSessionId() ||
						!ctx.sessionManager.getBranch().some((entry) => entry.id === leaf)
					)
						return;
					const latest = load(ctx);
					if (latest.mode === "autonomous" && !latest.tasks.some((task) => task.status === "running"))
						save(pi, { ...latest, mode: "direct" });
				};
				return ctx.ui.notify("Stopping workers and turning autopilot off after shutdown.", "info");
			}
			if (arg === "stop") return status(ctx);
		}
		if (mission) {
			if (arg === "pause" && mission.phase === "running") {
				mission.phase = "paused";
				return ctx.ui.notify("Mission paused. Current wave drains; deadline continues.", "info");
			}
			if (arg === "resume" && mission.phase === "paused") {
				mission.phase = "running";
				mission.wake?.();
				return status(ctx);
			}
			return ctx.ui.notify("Mission already active. Use /mission, pause, resume or stop.", "warning");
		}
		const flow = load(ctx);
		if (arg === "off" || /^on(?:\s|$)/.test(arg)) {
			if (
				liveBatches.has(pi) ||
				!ctx.isIdle() ||
				ctx.hasPendingMessages() ||
				flow.tasks.some((t) => t.status === "running")
			) {
				return ctx.ui.notify("Wait for active work before changing mode.", "warning");
			}
			const goal = arg.slice(2).trim();
			if (arg === "off") {
				if (flow.mode === "autonomous") save(pi, { ...flow, mode: "direct" });
				return ctx.ui.notify("Autopilot off. No automatic restart.", "info");
			}
			if (goal) {
				if (goal.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(goal) || redactSecrets(goal).redacted)
					return ctx.ui.notify("Use a goal up to 4096 characters without controls or credentials.", "warning");
				if (!flow.archived && (flow.brief || flow.prd || flow.tasks.length || flow.approved)) {
					return ctx.ui.notify(
						"Active plan preserved. Use /board archive first or /autopilot on without a goal.",
						"warning",
					);
				}
				save(pi, { mode: "guided", brief: goal, prd: "", tasks: [], approved: false, archived: false });
				return ctx.ui.notify(
					"Goal saved. Start /grill when ready, then /prd, /slice, /board approve and /autopilot on. Nothing sent.",
					"info",
				);
			}
			if (flow.mode !== "autonomous") save(pi, { ...flow, mode: "autonomous" });
			return ctx.ui.notify(
				"Autopilot on. No execution authority. Review /board, then /autopilot preview and run.",
				"info",
			);
		}
		const settings = /^(workers|duration)\s+([1-9]\d*)([mh]?)$/.exec(arg);
		if (settings) {
			const value = Number(settings[2]);
			const duration = value * (settings[3] === "h" ? 60 : 1);
			if (settings[1] === "workers" && !settings[3] && value <= 8) workers = value;
			else if (settings[1] === "duration" && duration <= 1440) minutes = duration;
			else return ctx.ui.notify(usage, "warning");
			return status(ctx);
		}
		const request = /^(preview|run)(?:\s+([1-8]))?$/.exec(arg);
		if (!request) return ctx.ui.notify(usage, "warning");
		const limit = Number(request[2] ?? 8);
		const tasks = ready(flow, limit);
		const blockers = collectPreconditionBlockers(flow, ctx, liveBatches.has(pi));
		const blocked = admission(ctx, options, workers);
		if (blocked) blockers.push(blocked);
		if (!tasks.length) blockers.push("no independent ready AFK tasks");
		if (
			tasks.some((task) =>
				[task.title, ...task.criteria, ...task.areas].some((text) => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)),
			)
		) {
			return ctx.ui.notify("Task text contains control characters. Review the board before dispatch.", "warning");
		}
		const deps = options.executorDeps;
		const destinations = deps && !options.run ? resolveDestinations(deps, ctx) : undefined;
		if (!options.run && !destinations) blockers.push("worker destinations unavailable");
		const body = [
			...(destinations ? [destinations.description] : []),
			`${tasks.length} ready AFK tasks (limit ${limit}), ${workers} workers, up to ${Math.ceil(tasks.length / workers)} waves, ${minutes}m total.`,
			...tasks.map(
				(task) =>
					`${formatBatchTask(task)} | requires: ${task.dependsOn.join(", ") || "none"}\n${task.criteria.map((c) => `  • ${c}`).join("\n")}`,
			),
			`Isolated Night Shift checkouts; native coding, verification, review and bounded fixes within session budgets.`,
			"Stop on failure or uncertainty. Retain workspaces for human review; never auto-accept or merge.",
		];
		if (request[1] === "preview" || blockers.length) {
			if (blockers.length) body.unshift(`Not runnable: ${blockers.join("; ")}`);
			return ctx.ui.notify(body.join("\n"), blockers.length ? "warning" : "info");
		}
		if (!ctx.hasUI) return ctx.ui.notify("Interactive confirmation required.", "warning");
		const current: Mission = { phase: "preflight", tasks, completed: 0, controller: new AbortController() };
		const signals = [current.controller.signal];
		if (ctx.signal) signals.push(ctx.signal);
		if (deps) signals.push(deps.specialists.signal);
		const signal = AbortSignal.any(signals);
		const context: ExtensionCommandContext = Object.create(ctx, { signal: { value: signal } });
		const unchanged = captureBranch(ctx);
		mission = current;
		try {
			const model = ctx.model;
			const check = () => {
				if (current.deadline && Date.now() >= current.deadline) return "mission deadline reached";
				if (ctx.model !== model) return "selected model changed";
				if (destinations && !destinations.unchanged()) return "worker destinations changed";
				return admission(context, options, workers);
			};
			const source = options.run ? undefined : await cleanHead(ctx.cwd, signal);
			if (source) body.unshift(`Source ${source.branch} at ${source.head}`);
			if (
				signal.aborted ||
				!unchanged() ||
				check() ||
				!(await ctx.ui.confirm("Authorize exactly this background mission?", body.join("\n"), { signal }))
			)
				return;
			if (
				signal.aborted ||
				!unchanged() ||
				liveBatches.has(pi) ||
				check() ||
				!sameBatch(tasks, ready(load(ctx), limit))
			)
				return;
			current.phase = "running";
			current.deadline = Date.now() + minutes * 60_000;
			liveBatches.add(pi);
			const timer = setTimeout(() => stop("duration expired"), minutes * 60_000);
			const wake = () => current.wake?.();
			signal.addEventListener("abort", wake);
			pending = runWaves(current, context, source, check, destinations)
				.catch(() => "deferred: check isolation and board")
				.then((result) => {
					clearTimeout(timer);
					signal.removeEventListener("abort", wake);
					liveBatches.delete(pi);
					mission = undefined;
					last = signal.aborted ? "stopped" : result;
					current.off?.();
					ctx.ui.notify(`Mission ${last}. Inspect /board.`, last === "finished" ? "info" : "warning");
				})
				.catch(() => {
					/* A disposed extension no longer has a UI. */
				});
		} finally {
			if (!current.deadline) {
				mission = undefined;
				current.off?.();
				ctx.ui.notify("Preflight cancelled or changed. No dispatch.", "warning");
			}
		}
	}

	async function runWaves(
		current: Mission,
		ctx: ExtensionCommandContext,
		source: Source | undefined,
		check: () => string | undefined,
		destinations: ReturnType<typeof resolveDestinations>,
	) {
		const run =
			options.run ??
			(options.executorDeps && source && destinations
				? createExecutor(
						{ ...options.executorDeps, mission: { head: source.head, check, workspaces: new Set() } },
						destinations,
					)
				: undefined);
		if (!run) return "deferred: no sandbox executor";
		while (current.completed < current.tasks.length) {
			const unchanged = captureBranch(ctx);
			do {
				if (current.phase === "paused" && !ctx.signal?.aborted)
					await new Promise<void>((resolve) => {
						current.wake = resolve;
					});
				if (source) {
					const fresh = await cleanHead(ctx.cwd, ctx.signal);
					if (fresh.head !== source.head || fresh.branch !== source.branch)
						return "deferred: source branch changed";
				}
			} while (current.phase === "paused" && !ctx.signal?.aborted);
			const flow = load(ctx);
			const wave = current.tasks.slice(current.completed, current.completed + workers);
			const reason = check() ?? collectPreconditionBlockers(flow, ctx, false)[0];
			if (reason) return `deferred: ${reason}`;
			if (
				!unchanged() ||
				current.phase !== "running" ||
				!sameBatch(
					wave,
					ready(
						{ ...flow, tasks: flow.tasks.filter((t) => t.status !== "todo" || wave.some((w) => w.id === t.id)) },
						wave.length,
					),
				)
			)
				return "deferred: branch, deadline or tasks changed";
			if (!(await dispatchWave(pi, ctx, flow, wave, run, "autopilot"))) return "deferred: wave did not pass";
			current.completed += wave.length;
		}
		return "finished";
	}

	for (const name of ["autopilot", "ghost", "mission"]) {
		pi.registerCommand(name, {
			description:
				name === "mission" ? "Live mission and task status" : "Confirm and control isolated background board work",
			async handler(args, ctx) {
				try {
					if (name === "mission") return status(ctx);
					if (name === "ghost") {
						const action = args
							.trim()
							.replace(/^start(?=\s|$)/, "run")
							.replace(/^cancel$/, "stop");
						return await command(action, ctx);
					}
					await command(args, ctx);
				} catch {
					ctx.ui.notify(
						"Mission deferred. Check the session, clean Git HEAD and sandbox configuration.",
						"warning",
					);
				}
			},
		});
	}
}

function admission(ctx: ExtensionCommandContext, options: RegisterFlowOptions, workers: number): string | undefined {
	if (ctx.signal?.aborted || !ctx.isIdle() || ctx.hasPendingMessages()) return "session interrupted or busy";
	if (workers > resolvePolicyLimit(options)) return "workers exceed session concurrency limit";
	if (options.canContinue && !options.canContinue(ctx)) return "session busy or recovery required";
	if (!reconciled(ctx)) return "inspect /recovery review before dispatch";
	const deps = options.executorDeps;
	if (options.run && !deps) return;
	if (!deps?.sandbox || !(deps.sandbox.runHarness || deps.sandbox.createTools)) return "sandbox unavailable";
	if (!hasDurableRecovery(ctx)) return "use a saved session with a conversation for durable recovery";
	if (!ctx.model || !ctx.isProjectTrusted()) return "select a model and trust the project first";
	if (
		deps.specialists.externalActive ||
		deps.specialists.mode === "only" ||
		deps.specialists.signal.aborted ||
		!(workers <= deps.specialists.limit)
	)
		return "native specialists unavailable or over limit";
	return deps.sessionLimitMessage?.() || checkRequestBudget(deps.routing(ctx).remaining()) || undefined;
}

// Slash commands do not pass through tool_call. Reject incomplete or malformed recovery records.
function reconciled(ctx: ExtensionCommandContext): boolean {
	const pending = new Set<string>();
	const seen = new Set<string>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== "super-harness:recovery:v1") continue;
		const data: unknown = entry.data;
		if (!data || typeof data !== "object" || !("id" in data) || !("state" in data)) return false;
		const { id, state } = data;
		if (typeof id !== "string" || !/^[a-f0-9]{24}$/.test(id)) return false;
		if (state === "started") {
			if (seen.has(id) || !("tool" in data) || typeof data.tool !== "string" || pending.size >= 128) return false;
			seen.add(id);
			pending.add(id);
		} else if (
			(state !== "completed" && state !== "failed" && state !== "acknowledged" && state !== "skipped") ||
			!pending.delete(id)
		)
			return false;
	}
	return !pending.size;
}

type Source = { head: string; branch: string };

const git = promisify(execFile);

// Pin the clean source before consent, then check every isolated checkout against it.
async function cleanHead(cwd: string, signal?: AbortSignal): Promise<Source> {
	const { stdout } = await git(
		"git",
		[
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"core.fsmonitor=false",
			"status",
			"--porcelain=v2",
			"--branch",
			"--untracked-files=normal",
			"--ignore-submodules=none",
		],
		{
			cwd,
			signal,
			timeout: 15_000,
			env: {
				PATH: process.env.PATH,
				SystemRoot: process.env.SystemRoot,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_ALLOW_PROTOCOL: "file",
				GIT_NO_LAZY_FETCH: "1",
				GIT_NO_REPLACE_OBJECTS: "1",
				GIT_OPTIONAL_LOCKS: "0",
			},
		},
	);
	const head = /^# branch\.oid ([0-9a-f]{40}(?:[0-9a-f]{24})?)\r?\n/.exec(stdout);
	const branch = /^# branch\.head (.+)$/m.exec(stdout);
	if (
		!head ||
		!branch ||
		stdout
			.trimEnd()
			.split(/\r?\n/)
			.some((line) => !line.startsWith("# branch."))
	)
		throw new Error("Expected a clean checkout");
	return { head: head[1], branch: branch[1] };
}
