// Session-local worker metrics shared by the TUI and the opt-in local dashboard.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getTerminalColorMode, parseColor, styleText, Text, visibleWidth } from "@earendil-works/pi-tui";
import type { ToolActivityEvent } from "./activity.ts";
import { DashboardServer } from "./dashboard-web.ts";
import { resolveIconMode } from "./icons.ts";
import { BUILTIN_SUB_HARNESSES } from "./presets.ts";
import type { SubHarnessEvent, SubHarnessRunResult } from "./types.ts";

interface Worker {
	agent: string;
	tool: string;
	state: "idle" | "running" | SubHarnessRunResult["kind"];
	elapsedMs: number;
	tools: number;
	tokens: number;
	cost: number;
}

interface Run {
	started: number;
	worker: Worker;
	active: Map<string, string>;
}

/** All metrics start at session_start, including on resume. Only the displayed worker list is capped. */
export interface DashboardSnapshot {
	main: Worker;
	workers: Worker[];
	session: { tokens: number; cost: number; tools: number; workers: number };
}

const agents = new Set(BUILTIN_SUB_HARNESSES.map(({ id }) => id));
const tools = new Set([
	"read",
	"write",
	"edit",
	"bash",
	"powershell",
	"grep",
	"find",
	"ls",
	"invoke_harness",
	"run_swarm",
	"check_statechart",
]);
const usage = "/dashboard show|hide|status|web|stop";
const widget = "lyra-dashboard";
const maxWorkers = 32;

// Pinwheel #13 cropped to the ink and sampled at 8×8 dots for the two fixed summary rows.
const pinwheel = [
	{ dots: "⡀⢞⡩⣅", fg: parseColor("#a3ffdf") },
	{ dots: "⠙⠶⠃⠜", fg: parseColor("#009ab8") },
];

function createRun(agent: string, state: "running" | "idle"): Run {
	return {
		started: Date.now(),
		active: new Map(),
		worker: { agent, tool: "", state, elapsedMs: 0, tools: 0, tokens: 0, cost: 0 },
	};
}

function measured(value: number): number {
	return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function finish({ worker, active, started }: Run, state: Worker["state"]): void {
	active.clear();
	worker.state = state;
	worker.tool = "";
	worker.elapsedMs = Math.max(0, Date.now() - started);
}

function addWorker(session: DashboardSnapshot["session"], worker: Worker): void {
	session.workers++;
	session.tools += worker.tools;
	session.tokens += worker.tokens;
	session.cost += worker.cost;
}

export class Dashboard {
	private main = createRun("Lyra", "idle");
	private counted = new WeakSet<AssistantMessage>();
	private evicted = { tokens: 0, cost: 0, tools: 0, workers: 0 };
	private readonly running = new Map<string, Run>();
	private readonly completed = new Map<string, Worker>();
	private timer?: ReturnType<typeof setInterval>;
	private readonly server = new DashboardServer(() => this.snapshot());
	private ui?: ExtensionCommandContext["ui"];
	private web?: Promise<string>;
	private generation = 0;

	constructor(pi: ExtensionAPI) {
		pi.registerCommand("dashboard", {
			description: usage,
			handler: async (args, ctx) => {
				switch (args.trim()) {
					case "show":
						if (!ctx.hasUI || ctx.mode !== "tui") return;
						this.ui = ctx.ui;
						this.refresh();
						return;
					case "hide":
						this.hide();
						return;
					case "":
					case "status":
						ctx.ui.notify(
							`Dashboard ${this.ui ? "shown" : "hidden"}, web ${this.web ? "on" : "off"}\n${this.lines().join("\n")}`,
							"info",
						);
						return;
					case "web":
						return this.open(ctx);
					case "stop":
						await this.stop();
						ctx.ui.notify("Web dashboard stopped.", "info");
						return;
					default:
						ctx.ui.notify(usage, "warning");
				}
			},
		});
		// History cannot reconstruct specialist activity, so count only live events for everyone.
		pi.on("session_start", () => this.reset());
		pi.on("agent_start", () => {
			this.main.started = Date.now();
			this.main.active.clear();
			this.main.worker.state = "running";
			this.main.worker.tool = "";
			this.refresh();
		});
		pi.on("tool_execution_start", ({ toolCallId, toolName }) => {
			this.trackTool(this.main, toolCallId, toolName);
		});
		pi.on("tool_execution_end", ({ toolCallId }) => {
			this.trackTool(this.main, toolCallId);
		});
		pi.on("message_end", ({ message }) => {
			if (message.role !== "assistant") return;
			this.record(message);
			this.refresh();
		});
		pi.on("agent_end", () => {
			if (this.main.worker.state !== "running") return;
			finish(this.main, "idle");
			this.refresh();
		});
		pi.on("session_shutdown", async () => {
			this.hide();
			this.reset();
			await this.stop();
		});
	}

	private reset(): void {
		this.running.clear();
		this.completed.clear();
		this.main = createRun("Lyra", "idle");
		this.counted = new WeakSet();
		this.evicted = { tokens: 0, cost: 0, tools: 0, workers: 0 };
		this.refresh();
	}

	private record(message: AssistantMessage): void {
		if (this.counted.has(message)) return;
		this.counted.add(message);
		const { usage } = message;
		this.main.worker.tokens += measured(
			usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
		);
		this.main.worker.cost += measured(usage.cost.total);
	}

	event(event: SubHarnessEvent): void {
		if (event.kind !== "start" && event.kind !== "done" && event.kind !== "turn_end") return;
		const id = event.activityRunId;
		if (!id || id.length > 128) return;
		const run = this.running.get(id);
		if (event.kind === "start") {
			if (run || this.completed.has(id)) return;
			this.running.set(id, createRun(agents.has(event.harnessId) ? event.harnessId : "custom", "running"));
		} else {
			if (!run) return;
			const usage = event.kind === "done" ? event.result.usage : event.metrics;
			if (usage) {
				run.worker.tokens = measured(usage.totalTokens);
				run.worker.cost = measured(usage.cost);
			}
			if (event.kind === "done") {
				finish(run, event.result.kind);
				this.running.delete(id);
				this.completed.set(id, run.worker);
				if (this.completed.size > maxWorkers) {
					const [key, oldest] = this.completed.entries().next().value!;
					addWorker(this.evicted, oldest);
					this.completed.delete(key);
				}
			}
		}
		this.refresh();
	}

	activity(event: ToolActivityEvent): void {
		// Runner prefixes each tool call with the run UUID, even for concurrent copies of the same agent.
		if (event.id.length > 512) return;
		const separator = event.id.indexOf(":");
		if (separator < 1) return;
		const run = this.running.get(event.id.slice(0, separator));
		if (run) this.trackTool(run, event.id, event.kind === "start" ? event.tool : undefined);
	}

	private trackTool(run: Run, id: string, tool?: string): void {
		if (run.worker.state !== "running" || id.length > 512) return;
		if (tool !== undefined) {
			if (run.active.has(id)) return;
			if (run.active.size === 32) run.active.delete(run.active.keys().next().value ?? "");
			run.active.set(id, tools.has(tool) ? tool : "other");
			run.worker.tools++;
		} else if (!run.active.delete(id)) return;
		run.worker.tool = [...run.active.values()].at(-1) ?? "";
		this.refresh();
	}

	snapshot(): DashboardSnapshot {
		const now = Date.now();
		const current = ({ worker, started }: Run): Worker => ({
			...worker,
			elapsedMs: worker.state === "running" ? Math.max(0, now - started) : worker.elapsedMs,
		});
		const main = current(this.main);
		const workers: Worker[] = [];
		// Turn and final reports are cumulative replacements, not increments.
		const session = { ...this.evicted };
		session.tokens += main.tokens;
		session.cost += main.cost;
		session.tools += main.tools;
		// Show running work first in priority, filling spare rows with recent completions.
		let skip = this.completed.size + this.running.size - maxWorkers;
		for (const worker of this.completed.values()) {
			addWorker(session, worker);
			if (skip-- <= 0) workers.push({ ...worker });
		}
		for (const run of this.running.values()) {
			addWorker(session, run.worker);
			if (skip-- <= 0) workers.push(current(run));
		}
		return { main, workers, session };
	}

	private lines(limit = maxWorkers): string[] {
		const { main, workers, session } = this.snapshot();
		const metrics = ({ tools, tokens, cost }: Pick<Worker, "tools" | "tokens" | "cost">) =>
			`${tools} tool${tools === 1 ? "" : "s"} · ${tokens} tokens · $${cost.toFixed(4)}`;
		const line = (worker: Worker) => {
			const { agent, state, tool, elapsedMs } = worker;
			return `${agent} · ${state}${tool ? ` · ${tool}` : ""} · ${elapsedMs}ms · ${metrics(worker)}`;
		};
		return [
			line(main),
			`Live session · ${session.workers} worker${session.workers === 1 ? "" : "s"} · ${metrics(session)}`,
			...workers.slice(-limit).map(line),
		];
	}

	private refresh(): void {
		const ticking = this.ui && (this.main.worker.state === "running" || this.running.size > 0);
		if (ticking) {
			this.timer ??= setInterval(() => this.refresh(), 1000);
		} else if (this.timer !== undefined) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
		this.ui?.setWidget(widget, () => {
			const lines = this.lines(3);
			const text = new Text("", 1, 0);
			return {
				render: (width: number) => {
					text.setText(this.widgetLines(lines, width).join("\n"));
					return text.render(width);
				},
				invalidate: () => text.invalidate(),
			};
		});
	}

	private widgetLines(lines: string[], width: number): string[] {
		if (process.env.TERM === "dumb" || resolveIconMode(process.env, process.stdout.isTTY) === "off") return lines;
		// A wrapped row would split the mark. The widget also pads each side by one column.
		const gutter = visibleWidth(pinwheel[0].dots) + 1;
		if (lines.some((line) => visibleWidth(line) + gutter + 2 > width)) return lines;
		const mode = getTerminalColorMode();
		return lines.map((line, index) => {
			const row = pinwheel[index];
			const prefix = row ? `${styleText(row.dots, { fg: row.fg }, mode)} ` : " ".repeat(gutter);
			return prefix + line;
		});
	}

	/** Toggle the TUI dashboard widget and return true if it is now visible. */
	toggle(ctx: Pick<ExtensionCommandContext, "hasUI" | "mode" | "ui">): boolean {
		if (this.ui) {
			this.hide();
			return false;
		}
		if (!ctx.hasUI || ctx.mode !== "tui") return false;
		this.ui = ctx.ui;
		this.refresh();
		return true;
	}

	private hide(): void {
		this.ui?.setWidget(widget, undefined);
		this.ui = undefined;
		this.refresh();
	}

	private async open(ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const generation = this.generation;
		if (
			!this.web &&
			!(await ctx.ui.confirm(
				"Start local web dashboard?",
				"Share live metrics since session_start (no history) on localhost until stopped or the session ends.",
			))
		)
			return;
		if (generation !== this.generation) return;
		try {
			this.web ??= this.server.start();
			const url = await this.web;
			if (generation === this.generation) ctx.ui.notify(url, "info");
		} catch {
			if (generation !== this.generation) return;
			this.web = undefined;
			ctx.ui.notify("Could not start the local dashboard.", "error");
		}
	}

	private async stop(): Promise<void> {
		// Invalidate outstanding confirmations and wait for an in-flight listen before closing.
		this.generation++;
		if (!this.web) return;
		await this.web.catch(() => undefined);
		await this.server.stop();
		this.web = undefined;
	}
}
