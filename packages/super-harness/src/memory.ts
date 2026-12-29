// User-confirmed project facts, stored outside the checkout and recalled by topic.
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { type ExtensionAPI, type ExtensionUIContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { arr, compile, lit, obj, str } from "@earendil-works/pi-schema";
import { formatProjectFactsForPrompt, type ProjectFact, recordProjectFact } from "./decisions.ts";
import { redactSecrets } from "./secrets.ts";

const limit = 32;
const maxLength = 240;
const title = "Project memory";
const evidence = "user confirmation";
const usage = "add <fact> | lesson <fact> | list | review | forget <id> | clear";
const store = compile(
	obj({
		facts: arr(
			obj({
				kind: lit("fact"),
				id: str({ pattern: "^[a-f0-9]{12}$" }),
				title: lit(title),
				fact: str({ minLength: 1, maxLength }),
				evidence: lit(evidence),
				verified: lit(true),
				recordedAt: str({ maxLength: 32 }),
			}),
			{ maxItems: limit },
		),
	}),
);

/** Register /memory and return a read-only context provider for ordinary turns. */
export function registerMemory(pi: ExtensionAPI): (cwd: string, prompt: string) => string {
	pi.registerCommand("memory", {
		description: `Manage private project facts: ${usage}`,
		async handler(args, ctx) {
			const { ui } = ctx;
			if (!ctx.hasUI) return ui.notify("Project memory requires an interactive session.", "warning");
			const command = args.trim();
			try {
				const path = memoryPath(ctx.cwd);
				const facts = load(path);
				if (!command || command === "list") {
					return ui.notify(
						facts.map(({ id, fact }) => `${id}: ${fact}`).join("\n") || "No project facts.",
						"info",
					);
				}
				let next: ProjectFact[];
				if (command.startsWith("add ") || command.startsWith("lesson ")) {
					const fact = command
						.slice(command.indexOf(" ") + 1)
						.trim()
						.replace(/ +/g, " ");
					if (!safe(fact))
						return ui.notify(
							`Use one non-sensitive fact of at most ${maxLength} characters, not instructions.`,
							"warning",
						);
					if (facts.some((entry) => entry.fact.toLowerCase() === fact.toLowerCase()))
						return ui.notify("Fact already saved.", "info");
					if (facts.length >= limit) return ui.notify("Memory full. Forget a fact first.", "warning");
					const question = `Save this fact for this project and share it with the model on relevant turns?\n${fact}`;
					if (!(await ui.confirm(title, question))) return;
					next = [
						...facts,
						recordProjectFact({
							id: randomBytes(6).toString("hex"),
							title,
							fact,
							evidence,
							verified: true,
						}),
					];
				} else if (command === "review" || command.startsWith("forget ")) {
					const entry =
						command === "review"
							? await selectFact(facts, ui)
							: facts.find((item) => item.id === command.slice(7).trim());
					if (!entry) {
						if (command === "review") return;
						return ui.notify("Unknown fact ID. See /memory list.", "warning");
					}
					const action = command === "review" ? await ui.select(entry.fact, ["Re-confirm", "Forget"]) : "Forget";
					if (action === "Re-confirm") {
						if (!(await ui.confirm(title, `Still accurate and OK to share on relevant turns?\n${entry.fact}`)))
							return;
					} else if (action === "Forget") {
						if (!(await ui.confirm(title, `Forget ${entry.id}: ${entry.fact}?`))) return;
					} else return;
					next = facts.filter((item) => item !== entry);
					// Recall breaks ties by insertion order, so a renewed fact belongs at the end.
					if (action === "Re-confirm") next.push(recordProjectFact(entry));
				} else if (command === "clear") {
					if (!(await ui.confirm(title, `Forget all ${facts.length} facts for this project?`))) return;
					next = [];
				} else {
					return ui.notify(`Usage: /memory ${usage}`, "warning");
				}
				mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
				const target = memoryPath(ctx.cwd);
				if (target !== join(realpathSync(dirname(path)), basename(path)))
					throw new Error("Memory directory changed");
				save(target, facts, next);
				ui.notify(`Project memory updated (${next.length}/${limit}).`, "info");
			} catch {
				ui.notify("Project memory unavailable or changed. Check private storage and retry.", "error");
			}
		},
	});
	return recall;
}

async function selectFact(facts: ProjectFact[], ui: ExtensionUIContext): Promise<ProjectFact | undefined> {
	if (!facts.length) {
		ui.notify("No project facts to review.", "info");
		return;
	}
	const rows = facts.map(({ id, fact, recordedAt }) => {
		const time = Date.parse(recordedAt);
		const date = Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : "Unknown date";
		return `${date} · ${id}: ${fact}`;
	});
	const selected = await ui.select("Review project facts · oldest confirmation first", rows);
	return selected ? facts[rows.indexOf(selected)] : undefined;
}

// Reject rather than persist redacted fragments. Consent and private storage, not keyword filtering, establish provenance.
function safe(text: string): boolean {
	return (
		text.length > 0 &&
		text.length <= maxLength &&
		!/[\p{C}\p{Zl}\p{Zp}`<>]|\$\(/u.test(text) &&
		!/(?:password|passwd|secret|token|api[-_ ]?key|authorization|private[-_ ]?key)\b|\bbearer\s|:\/\/\S+@|\bsk-[\w-]+/i.test(
			text,
		) &&
		!/(?:^|[.!?;:]\s*)(?:please\s+)?(?:run|execute|ignore|disregard|override|always|never|you must|system|assistant|developer)\b/i.test(
			text,
		) &&
		!redactSecrets(text).redacted
	);
}

const common = new Set(
	"the and for from are how what why can you with this that about use uses using our please fix add update change project code file files tests test does should have where which is of to in on as it an at or by we do be my me".split(
		" ",
	),
);

function terms(text: string): Set<string> {
	return new Set(
		text
			.toLowerCase()
			.match(/[\p{L}\p{N}]+/gu)
			?.filter((word) => word.length >= 2 && !common.has(word)),
	);
}

function recall(cwd: string, prompt: string): string {
	const query = prompt.slice(0, 4096).trim();
	if (/^[/!]/.test(query)) return "";
	const topics = terms(query);
	if (!topics.size) return "";
	try {
		const ranked = load(memoryPath(cwd))
			.reverse()
			.map((entry) => ({
				entry,
				score: [...terms(entry.fact)].filter((word) => topics.has(word)).length,
			}))
			.filter((item) => item.score > 0)
			.sort((a, b) => b.score - a.score);
		return formatProjectFactsForPrompt(ranked.slice(0, 3).map((item) => item.entry));
	} catch {
		// Missing permissions or corrupt memory must not break ordinary prompts.
		return "";
	}
}

function memoryPath(cwd: string): string {
	const project = realpathSync(cwd);
	const agent = getAgentDir();
	if (!isAbsolute(agent)) throw new Error("Relative agent directory");
	const root = lstatSync(agent, { throwIfNoEntry: false }) ? realpathSync(agent) : agent;
	// Reject both a project-controlled symlink to external storage and a path resolving into the project.
	for (const location of [agent, root]) {
		const rel = relative(project, location);
		if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
			throw new Error("Project-local agent directory");
	}
	const dir = join(root, "project-memory");
	const stat = lstatSync(dir, { throwIfNoEntry: false });
	if (stat && (!stat.isDirectory() || (process.platform !== "win32" && stat.mode & 0o077)))
		throw new Error("Unsafe memory directory");
	return join(dir, `${createHash("sha256").update(project).digest("hex")}.json`);
}

function load(path: string): ProjectFact[] {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return [];
	if (!stat.isFile() || stat.size > 64 * 1024 || (process.platform !== "win32" && stat.mode & 0o077))
		throw new Error("Unsafe memory file");
	const data: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!store.check(data)) throw new Error("Invalid memory");
	const ids = new Set<string>();
	const seen = new Set<string>();
	for (const { id, fact } of data.facts) {
		const key = fact.toLowerCase();
		if (!safe(fact) || ids.has(id) || seen.has(key)) throw new Error("Invalid project fact");
		ids.add(id);
		seen.add(key);
	}
	return data.facts;
}

function save(path: string, previous: ProjectFact[], facts: ProjectFact[]): void {
	const lock = `${path}.lock`;
	const fd = openSync(lock, "wx", 0o600);
	try {
		try {
			// A concurrent re-confirmation can change only the timestamp.
			const current = load(path);
			if (
				current.length !== previous.length ||
				current.some(
					(entry, i) =>
						entry.id !== previous[i].id ||
						entry.fact !== previous[i].fact ||
						entry.recordedAt !== previous[i].recordedAt,
				)
			)
				throw new Error("Memory changed");
			writeFileSync(fd, `${JSON.stringify({ facts })}\n`);
		} finally {
			closeSync(fd);
		}
		renameSync(lock, path);
	} catch (error) {
		unlinkSync(lock);
		throw error;
	}
}
