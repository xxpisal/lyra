// Menu choices dispatch the same argument strings as the corresponding Lyra slash commands.
export type SubAction =
	| { kind: "run"; label: string; args: string; confirm?: string }
	| {
			kind: "input";
			label: string;
			prefix: string;
			prompt: string;
			confirm?: string;
			validate?: (value: string) => boolean;
	  }
	| { kind: "group"; label: string; children: readonly SubAction[] };

function run(label: string, args: string, confirm?: string): SubAction {
	return { kind: "run", label, args, ...(confirm && { confirm }) };
}

function input(
	label: string,
	prefix: string,
	prompt: string,
	confirm?: string,
	validate?: (value: string) => boolean,
): SubAction {
	return { kind: "input", label, prefix, prompt, ...(confirm && { confirm }), ...(validate && { validate }) };
}

function positiveAmount(value: string): boolean {
	return /^(?:\d+\.?\d*|\.\d+)$/.test(value) && Number.isFinite(Number(value)) && Number(value) > 0;
}

function group(label: string, ...children: SubAction[]): SubAction {
	return { kind: "group", label, children };
}

function toggle(label: string, prefix: string, confirmOn?: string, confirmOff?: string): SubAction {
	return group(label, run("On", `${prefix}on`, confirmOn), run("Off", `${prefix}off`, confirmOff));
}

const providerHealth = [
	run("Show provider health and fallback order", ""),
	run("Reset provider health", "reset", "Mark all available providers healthy and clear the fallback indicator?"),
];

export const subcommands: ReadonlyMap<string, readonly SubAction[]> = new Map([
	[
		"fallback",
		[
			run("Show fallback settings", ""),
			run("Preview cost-based order", "cost"),
			toggle("Automatic fallback", "", "Enable automatic retries with the configured fallback models?"),
			input(
				"Set fallback order",
				"order ",
				"Model IDs in order (provider/id, provider/id)",
				"Replace the session fallback order?",
			),
			toggle(
				"Paid models",
				"paid ",
				"Allow fallback to remote models or models with unknown pricing? Charges may apply.",
			),
			toggle(
				"Cross-provider fallback",
				"cross-provider ",
				"Allow fallback to send this conversation to another provider?",
			),
		],
	],
	["providers", providerHealth],
	[
		"dashboard",
		[
			run("Show agent dashboard", "show"),
			run("Hide agent dashboard", "hide"),
			run("View session metrics", "status"),
			run("Start local web dashboard", "web"),
			run("Stop local web dashboard", "stop"),
		],
	],
	[
		"tasks",
		[
			run("List background tasks", "list"),
			input("Start read-only research", "start ", "Research goal"),
			input("Show result", "show ", "Task ID"),
			input("Cancel task", "cancel ", "Task ID"),
		],
	],
	["health", providerHealth],
	[
		"agy",
		[
			run("Show Antigravity status", ""),
			group(
				"Specialist routing",
				run("Prefer Antigravity", "on"),
				run("Antigravity only", "only"),
				run("Native specialists only", "off"),
			),
			input(
				"Send a task to Antigravity",
				"",
				"Task for the external specialist",
				undefined,
				(value) => !/^(?:status|on|off|only|cancel|help)\b/i.test(value),
			),
			run("Cancel pending requests", "cancel", "Cancel pending Antigravity requests? Workspace changes may remain."),
		],
	],
	[
		"parallel",
		[
			run("Show concurrency settings", ""),
			toggle("Parallel specialists", ""),
			input("Set concurrency limit", "limit ", "Maximum simultaneous specialists (1–8)"),
		],
	],
	[
		"accounts",
		[
			run("Open account manager", ""),
			run("List accounts", "list"),
			run("Add a Codex account", "add"),
			input("Add a named Codex account", "add ", "New account name"),
			input("Switch Codex account", "switch ", "Account name", "Use this Codex account for subsequent requests?"),
			input(
				"Rename Codex account",
				"rename ",
				"Current name and new name, separated by a space",
				"Rename this Codex account?",
			),
			input(
				"Set Codex priority",
				"priority ",
				"Account name and rank, separated by a space (lower ranks first)",
				"Change the Codex account priority?",
			),
			toggle(
				"Automatic Codex account switching",
				"auto ",
				"Allow the request and conversation to be sent to another Codex account on a usage limit?",
			),
			input("Remove Codex account", "remove ", "Account name", "Remove this saved Codex account?"),
		],
	],
	[
		"usage",
		[run("Show usage for all providers", ""), input("Check one provider", "", "Provider ID (for example, codex)")],
	],
	[
		"memory",
		[
			run("List project facts", ""),
			run("Review saved facts", "review"),
			input("Save a project lesson", "lesson ", "Project observation"),
			input("Save a fact", "add ", "One non-sensitive project fact"),
			input("Forget a fact", "forget ", "Fact ID"),
			run("Forget all project facts", "clear"),
		],
	],
	[
		"budget",
		[
			run("Show spending and limits", ""),
			input(
				"Set session spending limit",
				"",
				"Session limit in USD",
				"Set the session spending limit to this amount?",
				positiveAmount,
			),
			group(
				"Session token limit",
				input(
					"Set limit",
					"tokens ",
					"Maximum tokens (positive whole number)",
					"Set the session token limit?",
					(value) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0,
				),
				run("Remove limit", "tokens off", "Remove the session token limit?"),
			),
			group(
				"Monthly spending limit",
				run("Show monthly spending and limit", "monthly"),
				input("Set limit", "monthly ", "Monthly limit in USD", "Save this monthly spending limit?", positiveAmount),
				run("Remove saved limit", "monthly off", "Remove the saved monthly spending limit?"),
			),
			run("Remove both session limits", "off", "Remove the session spending and token limits?"),
		],
	],
	["harness", [input("Pin a harness", "", "Harness ID from /harnesses"), run("Restore automatic routing", "auto")]],
	[
		"promote",
		[
			// Scope follows the ID, so the prompt collects both rather than prepending a scope.
			input(
				"Save a temporary harness",
				"",
				"Harness ID followed by user or project (default: user)",
				"Save this harness to disk in the selected scope?",
			),
		],
	],
	[
		"workspaces",
		[
			run("List parallel workspaces", ""),
			toggle(
				"Parallel Git workspaces",
				"",
				"Allow parallel runs to create Git workspaces that require manual merge and cleanup?",
				"Disable parallel Git workspaces for this session?",
			),
		],
	],
	["performance", [run("Show session performance", ""), toggle("Adaptive routing", "adaptive ")]],
	[
		"recovery",
		[
			run("Inspect task progress and tool effects", "inspect"),
			run("Resume last task after review", "resume"),
			run("Discard task progress", "discard"),
			run("Review interrupted calls", "review"),
			input(
				"Acknowledge a call",
				"ack ",
				"Call ID from recovery review",
				"Have you verified the effects? This marks the call acknowledged without replaying it.",
			),
		],
	],
	[
		"benchmark",
		[
			run("Show latest results and command help", ""),
			group(
				"Reports and history",
				run("Latest 10-task report", "report"),
				run("Latest 50-task report", "report 50"),
				run("10-task history", "history"),
				run("50-task history", "history 50"),
			),
			group("Paid replay comparison", run("Compare 10 tasks", "compare"), run("Compare 50 tasks", "compare 50")),
			group(
				"Installed CLI comparison",
				run("Pi and Lyra (10 tasks)", "installed"),
				run("Pi, Lyra, and Claude Code (10 tasks)", "installed claude"),
				run("Pi and Lyra (50 tasks)", "installed 50"),
				run("Pi, Lyra, and Claude Code (50 tasks)", "installed 50 claude"),
			),
			run("Cancel benchmark", "cancel", "Stop the running benchmark? Charges may already have accrued."),
		],
	],
	[
		"subscribe",
		[
			run("Show alert status", "status"),
			run("Watch failed tests and CI", "checks"),
			run("Review latest failure", "review"),
			run("Mark CI failure", "report"),
			input(
				"Set one-shot reminder",
				"remind ",
				"Minutes followed by m (1–1440m, for example 15m)",
				undefined,
				(value) => {
					const match = /^([1-9]\d{0,3})m$/.exec(value);
					return match !== null && Number(match[1]) <= 1440;
				},
			),
			run("Cancel alerts and clear history", "cancel", "Cancel session alerts, reminder, and failure history?"),
		],
	],
	["evaluate", [run("Run offline harness checks", ""), run("Evaluate the selected model on coding tasks", "coding")]],
	["lessons", [run("Review harness lessons", ""), run("Review coding lessons for the selected model", "coding")]],
	[
		"insights",
		[run("Summarize harness evaluations", ""), run("Summarize coding evaluations for the selected model", "coding")],
	],
	[
		"improve",
		[
			run("Suggest harness improvements", ""),
			run("Suggest coding improvements", "coding"),
			group(
				"Verify without saving",
				run("Run offline checks", "verify"),
				run("Run a guided coding trial", "verify coding"),
			),
		],
	],
]);
