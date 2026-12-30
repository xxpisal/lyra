// Lyra command center: browse by category or search all commands from the first level.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { chooseSubcommand } from "./subcommand-view.ts";

// Only literal command drafts belong here. Search text never becomes editor input.
const categories = {
	"Mission & automation": [
		"autopilot",
		"mission",
		"ghost",
		"watch",
		"heal",
		"simulate",
		"nightshift",
		"tasks",
		"subscribe",
	],
	"Planning & design": [
		"design",
		"council",
		"grill",
		"prd",
		"slice",
		"board",
		"workflow",
		"architect",
		"contract",
		"pstack",
	],
	"Build & review": [
		"forge",
		"pr",
		"factory",
		"prototype",
		"phased",
		"tdd",
		"qa",
		"proof",
		"changes",
		"alternatives",
		"browser-test",
	],
	"Memory & context": ["brain", "context", "dna", "memory", "learn", "lessons", "insights", "decisions", "compact"],
	"History & recovery": ["timeline", "recovery smart", "recovery", "checkpoint", "audit", "session", "tree"],
	"Agents & performance": [
		"dashboard",
		"harnesses",
		"harness",
		"swarm",
		"parallel",
		"performance",
		"evaluate",
		"benchmark",
		"improve",
	],
	"Workspace & settings": [
		"graph",
		"impact",
		"architecture",
		"features",
		"workspaces",
		"appearance",
		"settings",
		"hotkeys",
	],
	"Models & providers": ["model", "thinking", "providers", "accounts", "fallback", "health", "usage", "budget"],
};

const groups = Object.entries(categories).map(([label, names]) => ({
	kind: "group" as const,
	label,
	// Pi splits queries on slashes. Bare labels let exact names outrank prefixes (/pr vs /prd) and categories.
	children: names.map((name) => ({ kind: "run" as const, label: name, args: `/${name}` })),
}));
const menu = [...groups, ...groups.flatMap((group) => group.children)];

/** Register a review-only picker that never dispatches the selected command. */
export function registerControl(pi: ExtensionAPI): void {
	pi.registerCommand("control", {
		description: "Search Lyra commands and prefill one for review",
		async handler(_args, ctx) {
			const status = sessionStatus(ctx);
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				const list = groups.map(
					({ label, children }) => `${label}: ${children.map((item) => item.args).join(", ")}`,
				);
				const text = ["Lyra /control", ...status, ...list].join("\n");
				if (ctx.hasUI) ctx.ui.notify(text, "info");
				else console.error(text); // Headless UI notifications are discarded. Keep stdout machine-readable.
				return;
			}
			const draft = await chooseSubcommand(ctx, "/control", menu, [
				...status,
				"Select to prefill for review, not run.",
			]);
			if (draft !== undefined) ctx.ui.setEditorText(draft);
		},
	});
}

function sessionStatus(ctx: ExtensionCommandContext): string[] {
	const model = ctx.model;
	const session = `Model: ${model ? `${model.provider}/${model.id}` : "none selected"}`;
	const usage = ctx.getContextUsage();
	if (!usage || usage.tokens === null || usage.percent === null) return [session, "Context: usage unknown"];
	const remaining = Math.max(0, usage.contextWindow - usage.tokens);
	return [session, `Context: ${Math.round(usage.percent)}% used · ${remaining} of ${usage.contextWindow} tokens left`];
}
