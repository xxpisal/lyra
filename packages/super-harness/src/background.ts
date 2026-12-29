// Session-local research jobs; the injected runner owns read-only tool enforcement.
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { redactSecrets } from "./secrets.ts";

type Research = (task: string, ctx: ExtensionCommandContext, signal: AbortSignal) => Promise<string>;

interface Task {
	id: string;
	goal: string;
	state: "running" | "cancelling" | "cancelled" | "completed" | "failed";
	result?: string;
}

const usage = "/tasks [list|start <goal>|cancel <id>|show <id>]";
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export class BackgroundTasks {
	private readonly history: Task[] = [];
	private nextId = 1;
	private controller?: AbortController;
	private pending?: Promise<void>;
	private closed = false;

	constructor(pi: ExtensionAPI, run: Research) {
		pi.registerCommand("tasks", {
			description: usage,
			handler: async (args, ctx) => {
				if (this.closed || !ctx.hasUI || ctx.mode !== "tui") return;
				const command = args.trim();
				if (!command || command === "list") {
					const lines = this.history.map(({ id, state, goal }) => `#${id} ${state}: ${goal.slice(0, 120)}`);
					ctx.ui.notify(lines.join("\n") || `No background tasks. ${usage}`, "info");
					return;
				}
				const start = /^start\s+(.+)$/s.exec(command);
				if (start) return this.start(start[1], ctx, run);
				const action = /^(show|cancel)\s+(\d+)$/.exec(command);
				if (!action) return ctx.ui.notify(usage, "warning");
				const task = this.history.find(({ id }) => id === action[2]);
				if (!task) return ctx.ui.notify("Unknown task ID.", "warning");
				if (action[1] === "cancel" && task.state === "running") {
					task.state = "cancelling";
					this.controller?.abort();
				}
				const detail = action[1] === "show" ? `: ${task.goal}\n${task.result ?? ""}` : "";
				ctx.ui.notify(`#${task.id} ${task.state}${detail}`, "info");
			},
		});
		pi.on("session_shutdown", async () => {
			this.closed = true;
			this.history.length = 0;
			this.controller?.abort();
			await this.pending;
		});
	}

	busy(): boolean {
		return this.controller !== undefined;
	}

	private async start(goal: string, ctx: ExtensionCommandContext, run: Research): Promise<void> {
		if (this.busy()) return ctx.ui.notify("A background task is already pending.", "warning");
		if (goal.length > 4096 || goal.replace(controls, "") !== goal || redactSecrets(goal).redacted) {
			return ctx.ui.notify("Use a goal up to 4096 characters without controls or credentials.", "warning");
		}
		// Reserve the slot before opening the dialog; chat cancellation must not cancel research.
		const controller = new AbortController();
		this.controller = controller;
		try {
			const approved = await ctx.ui.confirm(
				"Start read-only background research?",
				`The model may read project files and incur usage charges.\nGoal: ${goal}`,
				{ signal: controller.signal },
			);
			if (!approved || this.closed) return;
			const task: Task = { id: String(this.nextId++), goal, state: "running" };
			this.history.unshift(task);
			if (this.history.length > 20) this.history.pop();
			ctx.ui.notify(`Started task #${task.id}. Use /tasks cancel ${task.id} to stop.`, "info");
			this.pending = this.execute(task, ctx, run, controller.signal);
		} finally {
			if (!this.pending) this.controller = undefined;
		}
	}

	private async execute(task: Task, ctx: ExtensionCommandContext, run: Research, signal: AbortSignal): Promise<void> {
		try {
			const output = await run(task.goal, ctx, signal);
			if (this.closed || signal.aborted) return;
			const clean = stripVTControlCharacters(output).replace(controls, (c) => (c === "\n" ? c : ""));
			const text = redactSecrets(clean).text;
			task.result = text.length > 16000 ? `${text.slice(0, 16000)}\n[truncated]` : text;
			task.state = "completed";
		} catch {
			// Provider errors may contain private request data.
			if (!this.closed) task.state = "failed";
		} finally {
			this.controller = undefined;
			this.pending = undefined;
			if (!this.closed) {
				if (signal.aborted) task.state = "cancelled";
				ctx.ui.notify(
					`Task #${task.id} ${task.state}. /tasks show ${task.id}`,
					task.state === "failed" ? "error" : "info",
				);
			}
		}
	}
}
