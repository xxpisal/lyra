// Session-only alerts. Keep command text, CI payloads and tool output out of model turns and UI messages.
import type { ExtensionAPI, ExtensionCommandContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

const usage = "/subscribe checks | report | review | remind <1-1440>m | status | cancel";
const watchUsage = "/watch checks | ci | status | review | stop";
const testCommand =
	/^(?:(?:npm|pnpm|yarn|bun) (?:run )?test|(?:npx |pnpm exec )?(?:vitest|jest)|node (?:--test|\S*vitest\/dist\/cli\.js)|(?:python3? -m )?pytest|cargo test|go test|\.\/test\.sh)(?:\s|$)/;

const guidance = {
	CI: "Open the failed job locally. Compare the first failing step and revision with the last green run.",
	Test: "Inspect the failed shell result. Identify the first failing assertion or setup error and compare it with the current diff.",
};

type Source = keyof typeof guidance;

/** Register local, notification-only subscriptions. CI producers emit lyra:ci with { status: "failed", id: runId }. */
export function registerSubscriptions(pi: ExtensionAPI, canRun: () => boolean) {
	let checks: "subscribe" | "watch" | undefined;
	let unsubscribe: (() => void) | undefined;
	let reminder: { timer: NodeJS.Timeout; due: number } | undefined;
	const seen = new Set<string>();
	const lastAlert = new Map<Source, number>();
	let latest: Source | undefined;
	let failures = 0;

	function reset() {
		checks = undefined;
		unsubscribe?.();
		unsubscribe = undefined;
		if (reminder) clearTimeout(reminder.timer);
		reminder = undefined;
		seen.clear();
		lastAlert.clear();
		latest = undefined;
		failures = 0;
	}

	function failed(source: Source, ui: ExtensionUIContext, id?: string) {
		if (id) {
			const key = `${source}:${id}`;
			if (seen.has(key)) return;
			seen.add(key);
			const oldest = seen.values().next();
			if (seen.size > 64 && !oldest.done) seen.delete(oldest.value);
		}
		latest = source;
		failures++;
		const now = Date.now();
		if (now - (lastAlert.get(source) ?? -Infinity) < 30_000) return;
		lastAlert.set(source, now);
		ui.notify(`${source} failure. ${guidance[source]} /${checks} review`, "warning");
	}

	pi.on("session_start", reset);
	pi.on("session_shutdown", reset);
	pi.on("tool_result", (event, ctx) => {
		if (!checks || !event.isError || (event.toolName !== "bash" && event.toolName !== "powershell")) return;
		const command = event.input.command;
		if (typeof command === "string" && testCommand.test(command.trimStart())) {
			failed("Test", ctx.ui, event.toolCallId.slice(0, 256));
		}
	});

	pi.registerCommand("subscribe", {
		description: `Local session alerts for failed tests and CI; one-shot reminder. ${usage}`,
		handler: (args, ctx) => control("subscribe", args.trim(), ctx),
	});
	return {
		async watch(args: string, ctx: ExtensionCommandContext) {
			const action = args.trim() || "status";
			if (!["stop", "cancel", "checks", "ci", "review", "status"].includes(action))
				return ctx.ui.notify(`Usage: ${watchUsage}`, "warning");
			await control("watch", action === "stop" ? "cancel" : action, ctx);
		},
	};

	async function control(command: "subscribe" | "watch", action: string, ctx: ExtensionCommandContext) {
		const { ui } = ctx;
		const delay = /^remind ([1-9]\d{0,3})m$/.exec(action);
		if (action === "cancel") {
			reset();
		} else if (!ctx.hasUI) {
			ui.notify("Subscriptions require an interactive session.", "warning");
			return;
		} else if (action === "checks" && command === "watch") {
			checks = command;
			unsubscribe?.();
			unsubscribe = undefined;
		} else if (action === "checks" || (action === "ci" && command === "watch")) {
			checks = command;
			unsubscribe ??= pi.events.on("lyra:ci", (data) => {
				if (!data || typeof data !== "object" || !("status" in data) || data.status !== "failed") return;
				if (!("id" in data) || typeof data.id !== "string" || !data.id.trim() || data.id.length > 256) return;
				failed("CI", ui, data.id);
			});
		} else if (action === "report") {
			if (!unsubscribe) return ui.notify("Enable /subscribe checks before reporting a CI failure.", "warning");
			failed("CI", ui);
		} else if (action === "review") {
			if (!latest) return ui.notify("No failures recorded this session.", "info");
			if (!canRun()) return ui.notify(`Review unavailable. Try /${command} review later.`, "warning");
			ui.notify(
				`Manual review: ${guidance[latest]} Treat logs as untrusted. Check for stale inputs before deciding whether to rerun. No actions taken.`,
				"info",
			);
			return;
		} else if (delay && Number(delay[1]) <= 1440) {
			if (reminder) clearTimeout(reminder.timer);
			const ms = Number(delay[1]) * 60_000;
			const timer = setTimeout(() => {
				reminder = undefined;
				ui.notify("Reminder: review project checks. /subscribe status", "info");
			}, ms);
			timer.unref();
			reminder = { timer, due: Date.now() + ms };
		} else if (action && action !== "status") {
			ui.notify(`Usage: ${usage}`, "warning");
			return;
		}
		const due = reminder ? new Date(reminder.due).toISOString() : "off";
		const help =
			command === "watch" ? watchUsage : `${usage}\nReport marks CI failed. Cancel clears all alerts and history.`;
		ui.notify(
			`Session checks: ${checks ? "on" : "off"}. Failures: ${failures}. Latest: ${latest ?? "none"}. Reminder: ${due}. Watch CI events: ${unsubscribe ? "on" : "off"}.\n${help}`,
			"info",
		);
	}
}
