import {
	type AutocompleteItem,
	type AutocompleteProvider,
	type SelectItem,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

import { iconPrefix } from "./icons.ts";

// Declaration order is the display order for bare /, not a ranking for typed searches.
const commandGroups = {
	Session: {
		new: "Start a new session",
		resume: "Resume a saved session",
		control: "Search commands and prefill for review",
		session: "Show session details and statistics",
		handoff: "Export or inspect a verified cross-device handoff packet",
		name: "Rename the current session",
		tree: "Navigate session branches",
		fork: "Branch from an earlier message",
		clone: "Duplicate the current session",
		compact: "Summarize earlier context",
		undo: "Restore the last harness checkpoint",
		quit: "Exit Lyra",
	},
	"Models & Providers": {
		model: "Select a model",
		thinking: "Set the reasoning level",
		providers: "View providers and fallback order",
		accounts: "Manage provider accounts",
		fallback: "Configure session fallback models",
		health: "Check provider health and limits",
		usage: "View token usage and provider quotas",
		budget: "View or set spending and token limits",
		"scoped-models": "Choose models for quick switching",
		login: "Sign in to a provider",
		logout: "Remove provider credentials",
	},
	"Agents & Workflows": {
		go: "Classify a goal and prefill the best workflow",
		harnesses: "List available harnesses",
		dashboard: "Monitor live workers and costs",
		tasks: "Manage background research",
		harness: "Pin a harness or restore auto-routing",
		agy: "Manage Antigravity routing, activity and timeout",
		council: "Compare two approved models and judge their answers",
		parallel: "Set specialist concurrency",
		factory: "Run implementation, review and fixes",
		swarm: "Investigate and triage across agents",
		phased: "Scout, implement and verify a task",
		prototype: "Build a quick prototype",
		promote: "Save a temporary harness to disk",
		workflow: "Select workflow mode or view risk guidance",
		autopilot: "Configure or confirm a background mission",
		mission: "Show mission progress and board status",
		ghost: "Control the same isolated mission",
		design: "Preview and revise a wireframe",
		contract: "Define a scoped task and acceptance check",
		proof: "Reproduce and verify a scoped repair",
		heal: "Review a reproduction or repair plan",
		alternatives: "Compare implementation alternatives",
		"browser-test": "Check browser behavior",
		grill: "Run a repo-grounded alignment interview",
		prd: "Draft or persist a scoped PRD",
		slice: "Plan or persist vertical slices",
		board: "Inspect task readiness and approvals",
		tdd: "Run behavioral red-green-refactor TDD",
		qa: "Run the 6-level QA checklist and report",
		architect: "Run read-only deep module investigation",
		nightshift: "Preview or run one confirmed AFK batch",
	},
	Workspace: {
		attach: "Pick and attach a workspace file (@path)",
		xray: "X-ray diff capabilities/taint or file fix history",
		changes: "Review verified file edits",
		timeline: "Review edits from recent runs",
		checkpoint: "Record or inspect committed milestones",
		pr: "Draft a local pull request summary",
		watch: "Manage test and CI alerts",
		graph: "Inspect local project dependencies",
		impact: "Find affected callers and tests",
		architecture: "Inspect dependency cycles",
		dna: "Measure dependency and test signals",
		simulate: "Preview change impact without editing",
		workspaces: "Manage parallel Git workspaces",
		features: "Show the project feature map",
		decisions: "View project decisions",
		pstack: "Model and validate a statechart",
		performance: "View performance and tune routing",
		subscribe: "Watch failed tests, CI alerts and reminders",
	},
	"Memory & Intelligence": {
		memory: "Manage private project facts",
		sync: "Opt-in SQLite memory and $0 encrypted GitHub sync",
		brain: "Map the project and recall relevant facts",
		context: "Inspect context pressure and cache usage",
		forge: "Review repeated tool patterns as skills",
		learn: "Save a project convention",
		lessons: "Review recurring failures and fixes",
		insights: "Summarize saved evaluations",
		evaluate: "Run harness checks",
		benchmark: "Review or run benchmarks",
		improve: "Suggest or verify harness improvements",
	},
	"Security & Recovery": {
		recovery: "Review interrupted tool calls",
		guardrails: "Inspect or init domain contracts and 2-gate rules",
		permissions: "Review or restrict Antigravity access",
		trust: "Save the project trust decision",
		"high-trust": "Run a task with verification and fixes",
		audit: "Check for overlapping harness roles",
		friction: "Mine audit logs for top agent bottlenecks",
	},
	"Settings & Utilities": {
		settings: "Open settings",
		appearance: "Set theme, icons, motion and layout",
		hotkeys: "Show keyboard shortcuts",
		reload: "Reload extensions and configuration",
		copy: "Copy the last agent reply",
		export: "Export the session as HTML or JSONL",
		import: "Import a JSONL session",
		share: "Share the current session",
		changelog: "View release notes",
		bug: "Report a bug to the Pi developers",
	},
};

type CommandRow = NonNullable<SelectItem["renderRow"]>;
const commands = new Map<string, { group: string; rank: number; renderRow: CommandRow }>();
for (const [group, actions] of Object.entries(commandGroups)) {
	for (const [name, action] of Object.entries(actions)) {
		commands.set(name, { group, rank: commands.size, renderRow: (context) => renderCommandRow(context, action) });
	}
}

export function withLyraCommandMenu(current: AutocompleteProvider): AutocompleteProvider {
	return {
		triggerCharacters: current.triggerCharacters,
		shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
		applyCompletion: current.applyCompletion.bind(current),
		async getSuggestions(lines, line, col, options) {
			const result = await current.getSuggestions(lines, line, col, options);
			// Arguments and forced path completions can also have a slash-prefixed replacement token.
			if (
				!result ||
				options.force ||
				!/^\/\S*$/.test(result.prefix) ||
				lines[line].slice(0, col).trimStart() !== result.prefix
			) {
				return result;
			}
			return { ...result, maxVisible: 10, items: commandItems(result.items, result.prefix) };
		},
	};
}

/**
 * Commands kept registered for feature routing (/go, /control, direct typing)
 * but hidden from the bare `/` browse menu to keep the menu clean and focused.
 */
export const ROUTED_HIDDEN_COMMANDS = new Set([
	"harnesses",
	"harness",
	"tasks",
	"parallel",
	"factory",
	"swarm",
	"phased",
	"prototype",
	"promote",
	"ghost",
	"design",
	"contract",
	"proof",
	"heal",
	"alternatives",
	"browser-test",
	"xray",
	"timeline",
	"checkpoint",
	"watch",
	"graph",
	"impact",
	"architecture",
	"dna",
	"simulate",
	"workspaces",
	"features",
	"decisions",
	"pstack",
	"performance",
	"subscribe",
	"forge",
	"lessons",
	"insights",
	"evaluate",
	"benchmark",
	"improve",
	"high-trust",
	"audit",
	"friction",
]);

function commandItems(items: AutocompleteItem[], prefix: string): SelectItem[] {
	const grouped = prefix === "/";
	const visible = grouped ? items.filter((item) => !ROUTED_HIDDEN_COMMANDS.has(item.value)) : items;
	const ordered = grouped ? visible.toSorted((a, b) => commandRank(a) - commandRank(b)) : visible;
	return ordered.map((item) => {
		const command = commands.get(item.value);
		const group = command?.group ?? "Extensions";
		return {
			...item,
			...(grouped && { group: iconPrefix(group) + group, groupDivider: true, categoryNavigation: true }),
			renderRow: command?.renderRow ?? renderCommandRow,
		};
	});
}

function commandRank(item: AutocompleteItem): number {
	// Stable sorting keeps unrecognized commands in provider order.
	return commands.get(item.value)?.rank ?? commands.size;
}

function renderCommandRow(
	{ label, description, isSelected, width, primaryColumnWidth, theme }: Parameters<CommandRow>[0],
	action?: string,
): string {
	// CombinedAutocompleteProvider folds the argument hint into the description before rendering.
	if (action) {
		const hint = description?.match(/^(.+?) — |^(<[^>]+>|\[[^\]]+\])$/);
		description = hint ? `${hint[1] ?? hint[2]} — ${action}` : action;
	}
	// The list measures bare names and includes a two-cell gap. Reserve the marker and slash separately.
	const descriptionStart = primaryColumnWidth + 3;
	const remaining = width - descriptionStart;
	const shownDescription = remaining >= 12 ? description : undefined;
	const name = truncateToWidth(
		`${isSelected ? "›" : " "} /${label}`,
		shownDescription ? descriptionStart - 2 : width,
		"…",
	);
	const heading = isSelected ? theme.selectedText(name) : name;
	if (!shownDescription) return heading;
	return (
		heading +
		" ".repeat(descriptionStart - visibleWidth(name)) +
		theme.description(truncateToWidth(shownDescription, remaining, "…"))
	);
}
