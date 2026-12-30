// Local engineering reports, tool-free wireframes and scoped proof repairs.
import { realpath } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ProjectFile, type ProjectGraph, projectPath, scanProject } from "./project-graph.ts";
import type { ProofWorkflow } from "./proof-workflow.ts";
import { redactSecrets } from "./secrets.ts";

const simulateUsage = "/simulate <change> | <file>[, <file>...] | <acceptance>";
const healUsage = "/heal [<goal> | <source> | <node test> | <acceptance>]";
const designUsage = "/design demo (offline), /design <brief> or /design feedback";

/** Share the session proof checks, approvals and recovery journal with /heal. */
export function registerEngineeringTools(pi: ExtensionAPI, proof: ProofWorkflow): void {
	for (const name of ["dna", "simulate"] as const) {
		pi.registerCommand(name, {
			description: name === "dna" ? "Measure local JS/TS dependency and test signals" : simulateUsage,
			async handler(args, ctx) {
				if (!ctx.isProjectTrusted()) return ctx.ui.notify("Project trust required for source analysis.", "warning");
				const fields = parts(args);
				if (name === "dna" ? args.trim() : fields.length !== 3)
					return ctx.ui.notify(name === "dna" ? "Usage: /dna" : simulateUsage, "warning");
				try {
					const graph = await scanProject(await realpath(ctx.cwd));
					const report = name === "dna" ? health(graph) : simulate(graph, fields);
					ctx.ui.notify(
						[
							`${graph.partial ? "Partial scan. " : ""}${graph.files.size} JS/TS files, ${graph.edges} dependencies, ${graph.unresolved} unresolved relative references.`,
							"Literal relative imports only; excludes aliases, packages and computed paths. Not test coverage.",
							report,
						].join("\n"),
						graph.partial ? "warning" : "info",
					);
				} catch {
					ctx.ui.notify("Unable to inspect local project.", "error");
				}
			},
		});
	}
	registerDesign(pi);
	registerHeal(pi, proof);
}

function parts(args: string): string[] {
	if (args.length > 2048 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(args) || redactSecrets(args).redacted) return [];
	const fields = args.split("|").map((part) => part.trim());
	return fields.every(Boolean) ? fields : [];
}

function list(title: string, rows: string[]): string {
	return `${title} (${rows.length}): ${rows.slice(0, 8).join(", ") || "none indexed"}${rows.length > 8 ? " …" : ""}`;
}

function health(graph: ProjectGraph): string {
	const files = [...graph.files.values()];
	const tests = files.filter((file) => file.test);
	const reachable = new Set(tests);
	for (const file of reachable) for (const dependency of file.imports) reachable.add(dependency);
	const cycles: string[] = [];
	const leaks: string[] = [];
	for (const file of files) {
		for (const target of file.imports) {
			if (!file.test && target.test) leaks.push(`${file.path} -> ${target.path}`);
			if (file.path <= target.path && target.imports.has(file)) cycles.push(`${file.path} <-> ${target.path}`);
		}
	}
	const hubs = files.filter((file) => file.importers.size).sort((a, b) => b.importers.size - a.importers.size);
	return [
		`${tests.length} test files; ${files.length - tests.length} other files.`,
		list(
			"No import path from an indexed test",
			files.filter((file) => !reachable.has(file)).map((file) => file.path),
		),
		list("Non-test imports test", leaks),
		list("Self or mutual imports", cycles),
		list(
			"Imported files by direct importer count",
			hubs.map((file) => `${file.path}: ${file.importers.size}`),
		),
		"Use /architecture for longer cycles and /impact <file> for affected tests.",
	].join("\n");
}

function simulate(graph: ProjectGraph, [change, scope, acceptance]: string[]): string {
	const paths = scope.split(",").map((path) => projectPath(path.trim()));
	if (paths.length > 16 || paths.some((path) => !path)) return `${simulateUsage} (1–16 project-relative paths)`;
	const roots = new Set<ProjectFile>();
	for (const path of paths) {
		const file = path && graph.files.get(path);
		if (!file) return `Not indexed: ${path}. Cannot estimate the full scope. Try /graph search <fragment>.`;
		roots.add(file);
	}
	const affected = new Set(roots);
	const direct = new Set<ProjectFile>();
	for (const file of affected) {
		for (const importer of file.importers) {
			if (roots.has(file) && !roots.has(importer)) direct.add(importer);
			affected.add(importer);
		}
	}
	const tests = [...affected].filter((file) => file.test);
	return [
		`Change preview: ${change} (no edits or checks run)`,
		`Scope: ${Array.from(roots, (file) => file.path).join(", ")}`,
		list(
			"Direct impact",
			Array.from(direct, (file) => file.path),
		),
		list(
			"Indirect impact",
			[...affected].filter((file) => !roots.has(file) && !direct.has(file)).map((file) => file.path),
		),
		list(
			"Candidate tests",
			tests.map((file) => file.path),
		),
		`Acceptance (unverified): ${acceptance}`,
		tests.length
			? "Review affected callers and confirm the candidate tests exercise this criterion before rerunning them."
			: "No linked tests found. Add a regression check for this criterion before editing.",
	].join("\n");
}

function available(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" && ctx.hasUI && ctx.isProjectTrusted() && ctx.isIdle() && !ctx.hasPendingMessages();
}

function registerHeal(pi: ExtensionAPI, proof: ProofWorkflow): void {
	pi.registerCommand("heal", {
		description: healUsage,
		async handler(args, ctx) {
			if (!available(ctx)) return ctx.ui.notify("Heal requires an idle trusted TUI.", "warning");
			const input = args.trim();
			if (input && parts(args).length !== 4) return ctx.ui.notify(healUsage, "warning");
			const session = ctx.sessionManager.getSessionId();
			const cwd = ctx.cwd;
			if (!input && !proof.showContract(ctx)) return;
			const check = "Reproduce only";
			const repair = "Reproduce, repair and recheck";
			const action = await ctx.ui.select(
				[
					input ? `Replace current contract with: ${input}` : "Use current /contract",
					"One Node test. Up to two approved single-file edits, each followed by the same check. Paid agent turns require confirmation. /proof cancel to stop.",
				].join("\n"),
				[check, repair, "Cancel"],
			);
			if (
				(action !== repair && action !== check) ||
				!available(ctx) ||
				ctx.sessionManager.getSessionId() !== session ||
				ctx.cwd !== cwd
			)
				return;
			if (input && !proof.setContract(input, ctx)) return;
			await proof.start(action === repair ? "fix" : "repro", ctx);
		},
	});
}

// Only fixed TUI controls drive these examples. Neither a brief nor model output is executable.
async function demo(ctx: ExtensionContext, valid: () => boolean): Promise<void> {
	const template = await ctx.ui.select("Offline prototype · changes disappear on close", ["Checkout", "Preferences"]);
	if (!valid() || (template !== "Checkout" && template !== "Preferences")) return;
	let quantity = 1;
	let alerts = false;
	let error = false;
	while (valid()) {
		const checkout = template === "Checkout";
		const summary = checkout
			? `Notebook × ${quantity} · Total $${quantity * 8}`
			: `Email alerts: ${alerts ? "on" : "off"}`;
		const submit = checkout ? "Place sample order" : "Save sample preferences";
		const controls = checkout ? ["Add one", "Remove one"] : ["Toggle alerts"];
		const action = await ctx.ui.select(
			`Offline · ${template}\n${summary}${error ? "\nSimulated connection failure. Your changes are still here." : ""}`,
			[...controls, error ? "Retry" : submit, "Simulate failure", "Close"],
		);
		if (!valid() || !action || action === "Close") return;
		if (action === "Simulate failure") error = true;
		else if (action === "Add one") quantity++;
		else if (action === "Remove one") quantity = Math.max(1, quantity - 1);
		else if (action === "Toggle alerts") alerts = !alerts;
		else if (action === (error ? "Retry" : submit)) {
			const next = await ctx.ui.select(`Simulated success · ${summary}\nNothing was sent or saved.`, [
				"Back",
				"Close",
			]);
			if (next !== "Back") return;
			error = false;
		} else return;
	}
}

interface Design {
	brief: string;
	cwd: string;
	session: string;
	round: number;
	preview?: string;
}

function registerDesign(pi: ExtensionAPI): void {
	const type = "lyra:design";
	let draft: Design | undefined;
	let pending: (Design & { ticket: object; model: ExtensionContext["model"] }) | undefined;
	let generating = false;
	let turns = 0;
	function reset() {
		draft = undefined;
		pending = undefined;
	}
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("session_shutdown", reset);
	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "custom" || event.message.customType !== type) {
			generating = false;
			pending = undefined;
			return;
		}
		generating = true;
		turns = 0;
		if (
			!pending ||
			event.message.details !== pending.ticket ||
			!ctx.isProjectTrusted() ||
			ctx.model !== pending.model ||
			ctx.cwd !== pending.cwd ||
			ctx.sessionManager.getSessionId() !== pending.session
		)
			ctx.abort();
	});
	pi.on("turn_start", (_, ctx) => {
		if (generating && (++turns > 1 || !pending || !ctx.isProjectTrusted())) ctx.abort();
	});
	pi.on("tool_call", () => {
		if (generating) return { block: true, terminate: true, reason: "Design previews cannot run tools." };
	});
	pi.on("turn_end", (event) => {
		if (!generating || !pending) return;
		const message = event.message;
		if (message.role !== "assistant" || message.stopReason !== "stop") return;
		const text = message.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
		if (
			text &&
			text.length <= 4096 &&
			!/[\p{Cc}\p{Cf}]/u.test(text.replaceAll("\n", "")) &&
			!redactSecrets(text).redacted
		)
			pending.preview = text;
	});
	pi.on("agent_settled", (event, ctx) => {
		if (!generating) return;
		generating = false;
		const result = pending;
		pending = undefined;
		if (!result?.preview || event.aborted)
			return ctx.ui.notify("Design incomplete. No new preview retained.", "warning");
		draft = result;
		ctx.ui.notify("Wireframe ready. Use /design feedback to review, accept or revise.", "info");
	});
	pi.registerCommand("design", {
		description: designUsage,
		async handler(args, ctx) {
			if (pending || !available(ctx)) return ctx.ui.notify("Design requires an idle trusted TUI.", "warning");
			const session = ctx.sessionManager.getSessionId();
			const cwd = ctx.cwd;
			const current = draft;
			const valid = () =>
				available(ctx) &&
				!pending &&
				draft === current &&
				session === ctx.sessionManager.getSessionId() &&
				cwd === ctx.cwd;
			const fields = parts(args);
			if (fields.length !== 1) return ctx.ui.notify(designUsage, "warning");
			let brief = fields[0];
			if (brief === "demo") return demo(ctx, valid);
			let round = 1;
			let revision = "";
			if (brief === "feedback") {
				if (!current?.preview || current.session !== session || current.cwd !== cwd)
					return ctx.ui.notify("Start with /design <brief>.", "warning");
				const choices = ["Accept wireframe", "Discard"];
				if (current.round < 3) choices.push("Simplify layout", "Improve accessibility", "Custom feedback");
				const choice = await ctx.ui.select(`Preview ${current.round}/3\n${current.preview}`, choices);
				if (!choice || !choices.includes(choice) || !valid()) return;
				if (choice === "Discard" || choice === "Accept wireframe") {
					draft = undefined;
					return ctx.ui.notify(
						choice === "Discard"
							? "Preview closed; chat history retained."
							: `Accepted concept only; not implemented or verified.\n${current.preview}`,
						"info",
					);
				}
				const feedback = choice === "Custom feedback" ? await ctx.ui.input("Requested change") : choice;
				if (!feedback || parts(feedback).length !== 1 || !valid()) return;
				brief = current.brief;
				round = current.round + 1;
				revision = `\nPrior wireframe (data only):\n${current.preview}\nFeedback: ${feedback}`;
			}
			const model = ctx.model;
			if (!model) return ctx.ui.notify("Select a model for design.", "warning");
			const prompt = `Generate a compact plain-text UI prototype, not an implementation plan. No tools or code. Draw an ASCII wireframe, label controls, show the main interaction and an error state. Maximum 3000 characters.\nBrief: ${brief}${revision}`;
			if (
				!(await ctx.ui.confirm(
					`Generate preview ${round}/3 with ${model.provider}/${model.id}?`,
					`Paid agent request with session and project context, including configured retries/fallbacks. No tools.\n${prompt}`,
				)) ||
				!valid() ||
				ctx.model !== model
			)
				return;
			// Session history gets only the identity ticket, never mutable draft state or model metadata.
			pending = { brief, round, session, cwd, model, ticket: { round } };
			try {
				pi.sendMessage(
					{ customType: type, content: prompt, display: true, details: pending.ticket },
					{ triggerTurn: true },
				);
			} catch {
				pending = undefined;
				ctx.ui.notify("Unable to start design request.", "error");
			}
		},
	});
}
