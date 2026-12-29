// Human alignment (/grill), PRD (/prd), and vertical slice (/slice) planning commands for Lyra.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type Flow, load, parseTasks, save, type Task } from "./state.ts";

const SLICE_SCHEMA = "id, title, criteria: string[], dependsOn: string[], areas: string[], mode: 'afk' | 'human'";
const SLICE_EXAMPLE =
	'[{"id":"slice-1","title":"End-to-end demoable slice","criteria":["Verifiable acceptance check"],"dependsOn":[],"areas":["src/module.ts"],"mode":"afk"}]';

const GRILL_USAGE = "/grill <topic> | /grill | /grill status";
const PRD_USAGE = "/prd [notes] | /prd set <text> | /prd status";
const SLICE_USAGE = `/slice [notes] | /slice set <JSON array> | /slice status\nFormat: ${SLICE_SCHEMA}\nExample: ${SLICE_EXAMPLE}`;

const SET_RE = /^set(?:\s+([\s\S]*))?$/i;
const STATUS_RE = /^(?:status|show)$/i;

/** Register /grill, /prd, and /slice planning commands on the Pi extension API. */
export function registerPlanning(pi: ExtensionAPI): void {
	pi.registerCommand("grill", {
		description: "Adaptive one-question alignment interview grounded in the repository",
		async handler(args, ctx) {
			await handleGrill(pi, args.trim(), ctx);
		},
	});

	pi.registerCommand("prd", {
		description: "Draft or explicitly persist (/prd set <text>) a scoped PRD",
		async handler(args, ctx) {
			await handlePrd(pi, args.trim(), ctx);
		},
	});

	pi.registerCommand("slice", {
		description: "Plan or explicitly persist (/slice set <JSON array>) demoable vertical slices",
		async handler(args, ctx) {
			await handleSlice(pi, args.trim(), ctx);
		},
	});
}

async function handleGrill(pi: ExtensionAPI, arg: string, ctx: ExtensionCommandContext): Promise<void> {
	if (STATUS_RE.test(arg)) {
		const raw = load(ctx);
		if (raw.archived) {
			ctx.ui.notify(`Previous plan is archived and excluded.\nUsage: ${GRILL_USAGE}`, "info");
			return;
		}
		if (!raw.brief) {
			ctx.ui.notify(`No active brief.\nUsage: ${GRILL_USAGE}`, "info");
			return;
		}
		ctx.ui.notify(
			[
				`Brief: ${raw.brief}`,
				`PRD: ${raw.prd ? `${raw.prd.length} chars` : "not set"}`,
				`Slices: ${raw.tasks.length}`,
				`Approved: ${raw.approved ? "yes" : "no"}`,
			].join("\n"),
			"info",
		);
		return;
	}

	const raw = load(ctx);
	const busy = runningWorkReason(ctx, raw, "grill");
	if (busy) {
		ctx.ui.notify(busy, "warning");
		return;
	}

	const active = activeFlow(raw);
	if (!arg) {
		if (!active.brief) {
			const prefix = raw.archived ? "Previous plan is archived and excluded. " : "";
			ctx.ui.notify(`${prefix}Start an interview with a topic.\nUsage: ${GRILL_USAGE}`, "warning");
			return;
		}
		pi.sendUserMessage(buildGrillPrompt(active));
		return;
	}

	const sameBriefOnly = active.brief === arg && !active.prd && active.tasks.length === 0 && !active.approved;
	if (sameBriefOnly) {
		pi.sendUserMessage(buildGrillPrompt(active));
		return;
	}

	const hasExistingPlan = Boolean(active.brief || active.prd || active.tasks.length > 0 || active.approved);
	if (hasExistingPlan) {
		const confirmed = await confirmOverwrite(
			ctx,
			"Overwrite active plan for new /grill?",
			[
				"Starting a new /grill brief will clear the active PRD and slices and invalidate approval.",
				active.brief ? `Current brief: ${truncate(active.brief, 120)}` : "",
				active.prd ? `Current PRD: ${active.prd.length} chars` : "",
				active.tasks.length > 0 ? `Current slices: ${active.tasks.length}` : "",
				active.approved ? "Current plan is approved; approval will be invalidated." : "",
			]
				.filter(Boolean)
				.join("\n"),
			"grill",
		);
		if (!confirmed) return;
	}

	const next: Flow = {
		mode: active.mode,
		brief: arg,
		prd: "",
		tasks: [],
		approved: false,
		archived: false,
	};
	if (!trySave(pi, next, ctx)) return;
	pi.sendUserMessage(buildGrillPrompt(next));
}

async function handlePrd(pi: ExtensionAPI, arg: string, ctx: ExtensionCommandContext): Promise<void> {
	if (STATUS_RE.test(arg)) {
		const raw = load(ctx);
		if (raw.archived) {
			ctx.ui.notify(`Previous plan is archived and excluded.\nUsage: ${PRD_USAGE}`, "info");
			return;
		}
		if (!raw.prd) {
			ctx.ui.notify(`No active PRD.\nUsage: ${PRD_USAGE}`, "info");
			return;
		}
		ctx.ui.notify(
			`Active PRD (${raw.prd.length} chars, approved: ${raw.approved ? "yes" : "no"}):\n${raw.prd}`,
			"info",
		);
		return;
	}

	const raw = load(ctx);
	const busy = runningWorkReason(ctx, raw, "prd");
	if (busy) {
		ctx.ui.notify(busy, "warning");
		return;
	}

	const active = activeFlow(raw);
	const setMatch = SET_RE.exec(arg);
	if (setMatch) {
		const text = (setMatch[1] ?? "").trim();
		if (!text) {
			ctx.ui.notify(`Provide PRD text to persist.\nUsage: ${PRD_USAGE}`, "warning");
			return;
		}
		if (active.prd.length > 0 || active.approved) {
			const confirmed = await confirmOverwrite(
				ctx,
				"Overwrite active PRD?",
				[
					active.prd.length > 0
						? `This replaces the existing PRD (${active.prd.length} chars).`
						: "This updates the active plan PRD.",
					active.approved ? "Current plan approval will be invalidated." : "Plan approval will remain unapproved.",
				].join("\n"),
				"prd",
			);
			if (!confirmed) return;
		}
		const next: Flow = {
			...active,
			prd: text,
			approved: false,
			archived: false,
		};
		if (!trySave(pi, next, ctx)) return;
		ctx.ui.notify(
			`Saved PRD (${text.length} chars). Plan approval invalidated; review and run /slice when ready.`,
			"info",
		);
		return;
	}

	if (!active.brief && !active.prd && !arg) {
		const prefix = raw.archived ? "Previous plan is archived and excluded. " : "";
		ctx.ui.notify(
			`${prefix}Run /grill <topic>, /prd <notes>, or /prd set <text> first.\nUsage: ${PRD_USAGE}`,
			"warning",
		);
		return;
	}

	pi.sendUserMessage(buildPrdPrompt(active, arg));
}

async function handleSlice(pi: ExtensionAPI, arg: string, ctx: ExtensionCommandContext): Promise<void> {
	if (STATUS_RE.test(arg)) {
		const raw = load(ctx);
		if (raw.archived) {
			ctx.ui.notify(`Previous plan is archived and excluded.\nUsage: ${SLICE_USAGE}`, "info");
			return;
		}
		if (raw.tasks.length === 0) {
			ctx.ui.notify(`No active slices.\nUsage: ${SLICE_USAGE}`, "info");
			return;
		}
		const lines = raw.tasks.map((task) => formatTaskLine(task));
		ctx.ui.notify(
			`Active slices (${raw.tasks.length}, approved: ${raw.approved ? "yes" : "no"}):\n${lines.join("\n")}`,
			"info",
		);
		return;
	}

	const raw = load(ctx);
	const busy = runningWorkReason(ctx, raw, "slice");
	if (busy) {
		ctx.ui.notify(busy, "warning");
		return;
	}

	const active = activeFlow(raw);
	const setMatch = SET_RE.exec(arg);
	if (setMatch) {
		const payload = (setMatch[1] ?? "").trim();
		if (!payload) {
			ctx.ui.notify(`Provide a JSON array of slices.\nUsage: ${SLICE_USAGE}`, "warning");
			return;
		}
		let tasks: Task[];
		try {
			tasks = parseTasks(payload);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(
				`Invalid slice JSON: ${message}\nExpected format: ${SLICE_SCHEMA}\nExample: ${SLICE_EXAMPLE}`,
				"warning",
			);
			return;
		}
		if (active.tasks.length > 0 || active.approved) {
			const confirmed = await confirmOverwrite(
				ctx,
				"Overwrite active slices?",
				[
					active.tasks.length > 0
						? `This replaces ${active.tasks.length} existing slice(s) and discards their status/evidence.`
						: "This updates the active plan slices.",
					active.approved ? "Current plan approval will be invalidated." : "Plan approval will remain unapproved.",
				].join("\n"),
				"slice",
			);
			if (!confirmed) return;
		}
		const next: Flow = {
			...active,
			tasks,
			approved: false,
			archived: false,
		};
		if (!trySave(pi, next, ctx)) return;
		const summary = tasks.map((task) => `${task.id} (${task.mode})`).join(", ") || "none";
		ctx.ui.notify(`Saved ${tasks.length} slice(s): ${summary}. Plan approval invalidated.`, "info");
		return;
	}

	if (!active.prd && !active.brief && !arg) {
		const prefix = raw.archived ? "Previous plan is archived and excluded. " : "";
		ctx.ui.notify(`${prefix}Define a PRD first (/prd or /prd set <text>).\nUsage: ${SLICE_USAGE}`, "warning");
		return;
	}

	pi.sendUserMessage(buildSlicePrompt(active, arg));
}

function activeFlow(flow: Flow): Flow {
	if (!flow.archived) return flow;
	return {
		mode: flow.mode,
		brief: "",
		prd: "",
		tasks: [],
		approved: false,
		archived: false,
	};
}

function runningWorkReason(ctx: ExtensionCommandContext, flow: Flow, command: string): string | undefined {
	if (!ctx.isIdle() || ctx.hasPendingMessages()) {
		return `Wait for the active turn and pending messages to finish before running /${command}.`;
	}
	if (!flow.archived) {
		const running = flow.tasks.filter((task) => task.status === "running");
		if (running.length > 0) {
			const ids = running.map((task) => task.id).join(", ");
			return `Cannot run /${command} while task(s) are running: ${ids}.`;
		}
	}
	return undefined;
}

async function confirmOverwrite(
	ctx: ExtensionCommandContext,
	title: string,
	message: string,
	command: string,
): Promise<boolean> {
	if (!ctx.hasUI) {
		ctx.ui.notify(`Cannot overwrite active plan in /${command} without an interactive UI.`, "warning");
		return false;
	}
	const confirmed = await ctx.ui.confirm(title, message, ctx.signal ? { signal: ctx.signal } : undefined);
	if (!confirmed || ctx.signal?.aborted) {
		ctx.ui.notify(`Cancelled /${command}; existing plan unchanged.`, "info");
		return false;
	}
	// Re-check after awaiting user input in case work started while the dialog was open.
	const busy = runningWorkReason(ctx, load(ctx), command);
	if (busy) {
		ctx.ui.notify(busy, "warning");
		return false;
	}
	return true;
}

function trySave(pi: ExtensionAPI, flow: Flow, ctx: ExtensionCommandContext): boolean {
	try {
		save(pi, flow);
		return true;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`Failed to save workflow state: ${message}`, "warning");
		return false;
	}
}

function buildGrillPrompt(flow: Flow): string {
	const lines = ["Lyra planning: /grill alignment interview.", `Brief: ${flow.brief}`];
	if (flow.prd) {
		lines.push(`Current PRD draft (for reference):\n${flow.prd}`);
	}
	lines.push(
		"",
		"Instructions:",
		"1. Explore the repository first (relevant files, existing patterns, types, tests) to answer everything the codebase already decides. Do not ask the user questions the repo can answer.",
		"2. Run an adaptive interview asking ONLY ONE focused question at a time, walking down the highest-impact unresolved decision.",
		"3. For each question, present concise options and include a clear recommendation with brief rationale grounded in the repo.",
		"4. Stop criteria: stop interviewing once scope boundaries, key interfaces, edge cases, and acceptance criteria are resolved (or if the user asks to stop). Then summarize the agreed decisions and suggest running /prd.",
		"5. Keep the user in control: do not edit files, do not start implementation, and do not create remote issues, PRs, or external tickets.",
	);
	return lines.join("\n");
}

function buildPrdPrompt(flow: Flow, notes: string): string {
	const lines = ["Lyra planning: /prd specification draft."];
	if (flow.brief) lines.push(`Brief: ${flow.brief}`);
	if (flow.prd) lines.push(`Existing PRD (to refine):\n${flow.prd}`);
	if (notes) lines.push(`User notes: ${notes}`);
	lines.push(
		"",
		"Instructions:",
		"Draft a concise, repo-grounded PRD with these explicit sections:",
		"1. Problem & Scope: in-scope goals and boundaries.",
		"2. Scoped Decisions: concrete design/product decisions and rationale.",
		"3. Rejections / Non-goals: explicitly rejected alternatives and out-of-scope items.",
		"4. Interfaces & Contracts: public APIs, types, commands, file boundaries, and invariants.",
		"5. Acceptance Criteria: verifiable, testable conditions for completion.",
		"6. QA & Verification Plan: automated tests, edge cases, failure modes, and manual checks.",
		"",
		"Constraints:",
		"- Do not edit files, do not start implementation, and do not create remote issues, PRs, or external tickets.",
		"- Present the PRD for human review. Tell the user to persist it explicitly with `/prd set <text>` once approved (persisting invalidates prior plan approval).",
	);
	return lines.join("\n");
}

function buildSlicePrompt(flow: Flow, notes: string): string {
	const lines = ["Lyra planning: /slice vertical slice breakdown."];
	if (flow.brief) lines.push(`Brief: ${flow.brief}`);
	if (flow.prd) lines.push(`PRD:\n${flow.prd}`);
	if (flow.tasks.length > 0) {
		lines.push(`Existing slices:\n${flow.tasks.map((task) => formatTaskLine(task)).join("\n")}`);
	}
	if (notes) lines.push(`User notes: ${notes}`);
	lines.push(
		"",
		"Instructions:",
		"1. Break the PRD into independently demoable end-to-end vertical slices (tracer bullets), not horizontal layer-only tasks.",
		"2. Identify explicit blockers and ordering via `dependsOn` (acyclic task IDs), affected `areas`, verifiable `criteria`, and execution `mode` (`afk` for unattended autonomous work, `human` for human-in-the-loop decisions/review).",
		"3. Provide the slices as a ready-to-save JSON array matching this exact input format:",
		`   Fields: ${SLICE_SCHEMA}`,
		`   Example: ${SLICE_EXAMPLE}`,
		"   Rules: unique safe IDs (`[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}`), non-empty `criteria` and `areas`, valid acyclic `dependsOn` references.",
		"",
		"Constraints:",
		"- Do not edit files, do not start implementation, and do not create remote issues, PRs, or external tickets.",
		"- Keep the user in control: present the slices for review and tell the user to persist them explicitly with `/slice set <JSON array>` (persisting invalidates prior plan approval).",
	);
	return lines.join("\n");
}

function formatTaskLine(task: Task): string {
	const deps = task.dependsOn.length > 0 ? ` dependsOn=[${task.dependsOn.join(", ")}]` : "";
	return `- ${task.id} [${task.mode}/${task.status}] ${task.title}${deps}`;
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}
