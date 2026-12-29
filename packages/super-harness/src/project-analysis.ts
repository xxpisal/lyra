// Read-only command views over a fresh, bounded project graph.
import { realpath } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ProjectFile, type ProjectGraph, projectJson, projectPath, scanProject } from "./project-graph.ts";

const usage = {
	graph: "/graph [<file> | search <path fragment>]",
	impact: "/impact <file>",
	architecture: "/architecture",
};

/** Register local dependency, reverse impact and architecture reports. */
export function registerProjectAnalysis(pi: ExtensionAPI): void {
	for (const name of ["graph", "impact", "architecture"] as const) {
		pi.registerCommand(name, {
			description: `${usage[name]} — local JS/TS ${name} analysis`,
			handler: async (args, ctx) => {
				const input = args.trim();
				const search = name === "graph" && (input === "search" || input.startsWith("search "));
				const path = projectPath(search ? input.slice(6).trim() : input);
				if (name === "architecture" ? input : !path && (input || name === "impact")) {
					return ctx.ui.notify(`Usage: ${usage[name]} (project-relative paths only)`, "warning");
				}
				try {
					const root = await realpath(ctx.cwd);
					const graph = await scanProject(root);
					const header = `${graph.partial ? "Partial scan: limits or skipped files. " : ""}${graph.files.size} files, ${graph.edges} dependencies, ${graph.unresolved} unresolved relative references.\nHeuristic JS/TS literal relative imports only (includes types); no aliases, packages, computed paths, hidden files or symlinks.`;
					const report = (body: string) => ctx.ui.notify(`${header}\n${body}`, graph.partial ? "warning" : "info");
					if (name === "architecture")
						return report(architecture(graph, await projectJson(root, "architecture.json")));
					if (!path || search) return report(searchFiles(graph, path));
					const file = graph.files.get(path);
					if (!file)
						return ctx.ui.notify(`${header}\nNot indexed: ${path}. Try /graph search <fragment>.`, "warning");
					if (name === "impact") return report(impact(file, await projectJson(root, "feature-map.json")));
					report([file.path, paths("Imports", file.imports), paths("Imported by", file.importers)].join("\n"));
				} catch {
					ctx.ui.notify("Project analysis unavailable. Check workspace access.", "error");
				}
			},
		});
	}
}

function searchFiles(graph: ProjectGraph, fragment = ""): string {
	const query = fragment.toLowerCase();
	const matches = [...graph.files.values()].filter((file) => file.path.toLowerCase().includes(query));
	if (!query) matches.sort((a, b) => b.importers.size - a.importers.size);
	return list(
		query ? "Path matches" : "Most imported",
		matches.map((file) => `${file.path} (${file.imports.size} imports, ${file.importers.size} importers)`),
	);
}

const limit = 10;

function list(title: string, rows: string[], count = rows.length): string {
	const more = count > limit ? `; ${count - limit} more not shown` : "";
	return `${title} (${count}${more}): ${rows.slice(0, limit).join(", ") || "none found"}`;
}

function paths(title: string, files: Iterable<ProjectFile>): string {
	return list(
		title,
		Array.from(files, (file) => file.path),
	);
}

function impact(file: ProjectFile, metadata: unknown): string {
	// Set iteration visits newly added nodes in breadth-first order, once even in cycles.
	const affected = new Set([file]);
	for (const item of affected) for (const importer of item.importers) affected.add(importer);
	const files = [...affected];
	const others = files.slice(1);
	return [
		`Potential impact of ${file.path} (not coverage or proof)`,
		paths(
			"Direct importers",
			others.filter((other) => file.importers.has(other)),
		),
		paths(
			"Indirect importers",
			others.filter((other) => !file.importers.has(other)),
		),
		paths(
			"Candidate tests",
			files.filter((other) => other.test),
		),
		candidateFeatures(metadata, new Set(files.map((item) => item.path))),
	].join("\n");
}

// Read only the feature-map fields used for matching; never print or run verifyCommand.
function candidateFeatures(metadata: unknown, affected: Set<string>): string {
	if (metadata === undefined) return "Candidate features unavailable: no .pi/feature-map.json.";
	const invalid = "Candidate features unavailable: invalid or unsafe .pi/feature-map.json.";
	if (!Array.isArray(metadata)) return invalid;
	const matches: string[] = [];
	for (const feature of metadata as unknown[]) {
		if (
			!feature ||
			typeof feature !== "object" ||
			!("id" in feature) ||
			typeof feature.id !== "string" ||
			feature.id.length > 64 ||
			!projectPath(feature.id) ||
			!("entryFiles" in feature) ||
			!Array.isArray(feature.entryFiles)
		)
			return invalid;
		let matched = false;
		for (const entry of feature.entryFiles) {
			const path = typeof entry === "string" && projectPath(entry);
			if (!path) return invalid;
			if (affected.has(path)) matched = true;
		}
		if (matched) matches.push(feature.id);
	}
	return list("Candidate features by entry file", matches);
}

interface Rule {
	from: string;
	to: string;
}

function rules(value: unknown): Rule[] | undefined {
	if (
		!value ||
		typeof value !== "object" ||
		Object.keys(value).length !== 1 ||
		!("forbidden" in value) ||
		!Array.isArray(value.forbidden) ||
		!value.forbidden.length ||
		value.forbidden.length > 64
	)
		return;
	const result: Rule[] = [];
	for (const rule of value.forbidden as unknown[]) {
		if (!rule || typeof rule !== "object" || Object.keys(rule).length !== 2 || !("from" in rule) || !("to" in rule))
			return;
		const from = typeof rule.from === "string" && projectPath(rule.from);
		const to = typeof rule.to === "string" && projectPath(rule.to);
		if (!from || !to) return;
		result.push({ from, to });
	}
	return result;
}

function architecture(graph: ProjectGraph, metadata: unknown): string {
	const groups = cycleGroups(graph);
	const cycles = list(
		"Cyclic groups (members, not routes)",
		groups
			.slice(0, limit)
			.map((group) => group.slice(0, 5).join(" + ") + (group.length > 5 ? ` + ${group.length - 5} more` : "")),
		groups.length,
	);
	const policy = rules(metadata);
	if (!policy) {
		const reason = metadata === undefined ? "Missing" : "Invalid or unsafe";
		return `${cycles}\n${reason} .pi/architecture.json; rules not checked. Use 1–64 direct file/directory bans, e.g. {"forbidden":[{"from":"src/core","to":"src/ui"}]}`;
	}
	const examples: string[] = [];
	let count = 0;
	const unmatched: string[] = [];
	for (const { from, to } of policy) {
		const source = `${from}/`;
		const target = `${to}/`;
		let foundSource = false;
		let foundTarget = false;
		for (const file of graph.files.values()) {
			if (file.path === to || file.path.startsWith(target)) foundTarget = true;
			if (file.path !== from && !file.path.startsWith(source)) continue;
			foundSource = true;
			for (const dependency of file.imports) {
				if (dependency.path !== to && !dependency.path.startsWith(target)) continue;
				if (count++ < limit) examples.push(`${file.path} -> ${dependency.path} (${from} -> ${to})`);
			}
		}
		if (!foundSource || !foundTarget) unmatched.push(`${from} -> ${to}`);
	}
	return [
		cycles,
		list(`Direct violations across ${policy.length} rules`, examples, count),
		list("Rules with unindexed endpoints", unmatched),
	].join("\n");
}

// Kosaraju's two passes, iterative so even a workspace-length chain fits the call stack.
function cycleGroups(graph: ProjectGraph): string[][] {
	const seen = new Set<ProjectFile>();
	const order: ProjectFile[] = [];
	for (const file of graph.files.values()) {
		if (seen.has(file)) continue;
		seen.add(file);
		const stack = [{ file, edges: file.imports.values() }];
		while (stack.length) {
			const frame = stack[stack.length - 1];
			const next = frame.edges.next();
			if (next.done) {
				order.push(frame.file);
				stack.pop();
			} else if (!seen.has(next.value)) {
				seen.add(next.value);
				stack.push({ file: next.value, edges: next.value.imports.values() });
			}
		}
	}
	const groups: string[][] = [];
	for (const file of order.reverse()) {
		if (!seen.delete(file)) continue;
		const group = [file];
		for (const member of group) {
			for (const importer of member.importers) if (seen.delete(importer)) group.push(importer);
		}
		if (group.length > 1 || file.imports.has(file)) groups.push(group.map((item) => item.path).sort());
	}
	return groups;
}
