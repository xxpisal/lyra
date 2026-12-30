// On-demand local project, context and skill views. No prompt hooks or model calls.
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { memoryPath, type registerMemory } from "./memory.ts";
import { recallSyncedMemories } from "./memory-sync.ts";
import { projectJson, projectPath, scanProject } from "./project-graph.ts";
import { measureContextPressure } from "./worker-budget.ts";

/** Register interactive reports and reviewed, inactive skill exports. */
export function registerIntelligence(pi: ExtensionAPI, recall: ReturnType<typeof registerMemory>): void {
	pi.registerCommand("brain", {
		description: "Local project map; /brain <topic> also retrieves relevant private memory",
		async handler(args, { cwd, hasUI, ui }) {
			if (!hasUI) return ui.notify("Project intelligence requires an interactive session.", "warning");
			try {
				const topic = args.trim();
				const lines = await projectMap(await realpath(cwd));
				if (topic) {
					const localMem = recall(cwd, topic);
					const syncedMem = recallSyncedMemories(cwd, topic);
					const combined = [localMem, syncedMem].filter(Boolean).join("\n");
					lines.push(combined || "No relevant memory available.");
				} else {
					lines.push("Use /brain <topic> to recall up to three facts locally.");
				}
				ui.notify(lines.join("\n"), "info");
			} catch {
				ui.notify("Project map unavailable. Check workspace access.", "error");
			}
		},
	});
	pi.registerCommand("context", {
		description: "Active context budget, last prompt cache and checkpoint advice",
		async handler(args, ctx) {
			if (args.trim()) return ctx.ui.notify("Usage: /context", "warning");
			ctx.ui.notify(contextReport(ctx), "info");
		},
	});
	pi.registerCommand("forge", {
		description: "Review repeated successful tool patterns: /forge skills [save]",
		async handler(args, ctx) {
			if (!ctx.hasUI) return ctx.ui.notify("Skill review requires an interactive session.", "warning");
			const mode = args.trim();
			if (mode && !["skills", "save", "skills save"].includes(mode))
				return ctx.ui.notify("Usage: /forge skills [save]", "warning");
			try {
				await forge(patterns(ctx.sessionManager.getBranch()), ctx, mode);
			} catch {
				ctx.ui.notify("Skill unavailable or destination changed. Check private storage and retry.", "error");
			}
		},
	});
}

// Use the bounded, symlink-safe feature reader used by /impact. Ignore proof text and commands.
const features = Type.Array(Type.Object({ id: Type.String({ maxLength: 64 }), entryFiles: Type.Array(Type.String()) }));

async function projectMap(root: string): Promise<string[]> {
	const graph = await scanProject(root);
	const files = [...graph.files.values()];
	const hubs = files.sort((a, b) => b.importers.size - a.importers.size).slice(0, 6);
	const lines = [
		`${graph.partial ? "Partial " : ""}JS/TS map: ${files.length} files (${files.filter((file) => file.test).length} tests), ${graph.edges} relative imports, ${graph.unresolved} unresolved.`,
		...hubs.map((file) => `${file.path} · ${file.importers.size} importers, ${file.imports.size} imports`),
	];
	const metadata = await projectJson(root, "feature-map.json");
	if (Check(features, metadata)) {
		lines.push(
			`Declared features: ${metadata.length} (first 8)`,
			...metadata.slice(0, 8).map((feature) => {
				const paths = feature.entryFiles.map(projectPath).filter(Boolean).slice(0, 3);
				return `${projectPath(feature.id) ?? "[hidden]"}: ${paths.join(", ") || "no visible entry files"}`;
			}),
		);
	} else if (metadata !== undefined) lines.push("Feature map invalid or unsafe.");
	lines.push("Inspect dependencies with /graph <file> or /impact <file>.");
	return lines;
}

function contextReport(ctx: ExtensionCommandContext): string {
	const usage = ctx.getContextUsage();
	const lines: string[] = [];
	if (!usage || usage.tokens === null || usage.percent === null) {
		lines.push(
			`Active context unknown · budget ${usage?.contextWindow ?? "unknown"}. Recheck after the next response.`,
		);
	} else {
		const { tokens, contextWindow, percent } = usage;
		const pressure = Math.round(percent) >= 85 ? "high" : Math.round(percent) >= 60 ? "elevated" : "low";
		lines.push(
			`Estimated active context: ${tokens}/${contextWindow} tokens (${percent.toFixed(1)}%) · ${Math.max(0, contextWindow - tokens)} remaining · ${pressure} pressure.`,
		);
		lines.push(
			pressure === "low"
				? "No checkpoint needed for space. Keep reads focused."
				: "Record decisions, open files, checks and next steps. /checkpoint save <name> <milestone> captures committed HEAD only, not local edits.",
		);
		if (pressure === "high") lines.push("Consider /compact after recording the handoff, before another large read.");
	}
	let cache = "Last prompt cache: unknown.";
	const last = ctx.sessionManager
		.getBranch()
		.findLast(
			(entry) => entry.type === "compaction" || (entry.type === "message" && entry.message.role === "assistant"),
		);
	if (last?.type === "message" && last.message.role === "assistant") {
		const { provider, model, usage: counters } = last.message;
		// Never apply the new model's window to a previous model's prompt.
		const sameModel = ctx.model?.provider === provider && ctx.model?.id === model;
		const measured = measureContextPressure(
			{ provider, id: model, contextWindow: sameModel ? (usage?.contextWindow ?? 0) : 0 },
			counters,
		);
		const prompt = measured.activePromptTokens;
		if (prompt) {
			const { cacheRead, cacheWrite } = counters;
			const share = measured.percent === undefined ? "" : ` (${measured.percent}% of budget, ${measured.level})`;
			cache = `Last prompt: ${prompt} tokens${share} · cache read ${cacheRead} (${((100 * cacheRead) / prompt).toFixed(1)}%), write ${cacheWrite}.`;
		}
	}
	return [...lines, cache, "See /performance for worker budgets, peak prompt and repeated reads."].join("\n");
}

const steps = new Map([
	["find", "Locate candidate files within scope."],
	["ls", "Check the relevant directory structure."],
	["grep", "Search for matching definitions and callers."],
	["read", "Read the relevant source, tests and constraints."],
	["edit", "Review the intended diff and apply only authorized changes."],
	["write", "Confirm the destination and overwrite policy before writing."],
	["bash", "Review the purpose and safety of any shell step with the user before proceeding."],
]);

interface Pattern {
	task: string;
	tools: string[];
	count: number;
}

// Only fixed categories and allowlisted tool names leave this pass, never arguments, results or prompt text.
function patterns(branch: SessionEntry[]): Pattern[] {
	const counts = new Map<string, Pattern>();
	let current: Pattern | undefined;
	const pending = new Map<string, string>();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") {
			const text =
				typeof message.content === "string"
					? message.content
					: (message.content.find((part) => part.type === "text")?.text ?? "");
			const task = /\b(fix|implement|edit|change|update|add|refactor)\b/i.test(text.slice(0, 256))
				? "change"
				: /\b(test|verify|check)\b/i.test(text.slice(0, 256))
					? "verification"
					: "investigation";
			current = { task, tools: [], count: 1 };
			pending.clear();
		} else if (current && message.role === "assistant") {
			if (message.stopReason === "toolUse") {
				for (const part of message.content) if (part.type === "toolCall") pending.set(part.id, part.name);
				continue;
			}
			if (message.stopReason === "stop" && !pending.size && current.tools.length >= 2) {
				const key = `${current.task}:${current.tools.join("-")}`;
				const prior = counts.get(key);
				if (prior) prior.count++;
				else counts.set(key, current);
			}
			current = undefined;
		} else if (current && message.role === "toolResult") {
			const tool = message.toolName;
			if (message.isError || !steps.has(tool) || pending.get(message.toolCallId) !== tool) {
				current = undefined;
				continue;
			}
			pending.delete(message.toolCallId);
			if (current.tools.at(-1) !== tool) current.tools.push(tool);
			if (current.tools.length > 8) current = undefined;
		}
	}
	return [...counts.values()].filter((item) => item.count >= 2).sort((a, b) => b.count - a.count);
}

async function forge(matches: Pattern[], { cwd, ui }: ExtensionCommandContext, mode: string): Promise<void> {
	if (!matches.length)
		return ui.notify(
			"No repeated pattern yet. Need two completed tasks with the same sequence of 2–8 successful tool steps.",
			"info",
		);
	const labels = matches.map((item) => `${item.count} completed ${item.task} tasks: ${item.tools.join(" → ")}`);
	const index = labels.length === 1 ? 0 : labels.indexOf((await ui.select("Review a pattern", labels)) ?? "");
	if (index < 0) return;
	const { task, tools } = matches[index];
	const name = `${task}-${tools.join("-")}`;
	// Outside both discovery trees. Exclusive creation preserves every previously reviewed version.
	const store = memoryPath(cwd);
	const base = store.replace(/\.json$/, `.${name}`);
	let version = 1;
	while (version <= 32 && lstatSync(`${base}.v${version}.md`, { throwIfNoEntry: false })) version++;
	if (version > 32) return ui.notify("Version limit reached for this skill.", "warning");
	const path = `${base}.v${version}.md`;
	const skill = [
		"---",
		`name: ${name}`,
		`description: Manual ${task} checklist for a user-approved scope.`,
		`version: ${version}`,
		"---",
		"",
		"Confirm scope, permissions and success criteria first.",
		...tools.map((tool, i) => `${i + 1}. ${tool}: ${steps.get(tool)}`),
		"Verify the outcome independently and report gaps.",
		"",
	].join("\n");
	const review = `${labels[index]}. Completion is not proof of correctness.\n${skill}`;
	if (!mode.endsWith("save")) return ui.notify(`${review}Review and save privately with /forge skills save.`, "info");
	if (
		!(await ui.confirm(
			"Save inactive local skill?",
			`${review}Save ${basename(path)} in private project memory? No activation or execution.`,
		))
	)
		return;
	if (memoryPath(cwd) !== store) throw new Error("Storage changed");
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	if (memoryPath(cwd) !== store || realpathSync(dirname(path)) !== dirname(path)) throw new Error("Storage changed");
	writeFileSync(path, skill, { flag: "wx", mode: 0o600 });
	ui.notify(
		`Saved inactive skill: project-memory/${basename(path)} under the agent directory. Inspect and copy manually to reuse.`,
		"info",
	);
}
