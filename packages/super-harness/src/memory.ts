// User-confirmed engineering memory and private project storage for named checkpoints.
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { type ExtensionAPI, type ExtensionUIContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { arr, compile, lit, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { formatProjectFactsForPrompt, PROVENANCE_SCHEMA, type ProjectFact, recordProjectFact } from "./decisions.ts";
import { redactSecrets } from "./secrets.ts";

const limit = 32;
const maxLength = 240;
const title = "Project memory";
const evidence = "user confirmation";
const usage =
	"add <fact> | lesson <text> | decision <text> | reject <approach and reason> | search <topic> | list | review | forget <id> | clear";
const categories = new Map([
	["add", title],
	["lesson", "Lesson"],
	["decision", "Decision"],
	["reject", "Rejected approach"],
	["rejected", "Rejected approach"],
]);
const store = compile(
	obj({
		facts: arr(
			obj({
				kind: lit("fact"),
				id: str({ pattern: "^[a-f0-9]{12}$" }),
				title: oneOf([title, "Lesson", "Decision", "Rejected approach"]),
				fact: str({ minLength: 1, maxLength }),
				evidence: lit(evidence),
				verified: lit(true),
				provenance: opt(PROVENANCE_SCHEMA),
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
				const [verb, ...rest] = command.split(" ");
				const fact = rest.join(" ").trim().replace(/ +/g, " ");
				if (!command || command === "list" || (verb === "search" && fact)) {
					const results = verb === "search" ? matches(facts, terms(fact.slice(0, 4096))) : facts;
					return ui.notify(
						results.map((entry) => `${entry.id}: ${describeFact(entry)}`).join("\n") || "No project facts.",
						"info",
					);
				}
				let next: ProjectFact[];
				const category = categories.get(verb);
				if (category) {
					if (!safeProjectNote(fact))
						return ui.notify(
							`Use one non-sensitive fact of at most ${maxLength} characters, not instructions.`,
							"warning",
						);
					if (facts.some((entry) => entry.fact.toLowerCase() === fact.toLowerCase()))
						return ui.notify("Fact already saved.", "info");
					if (facts.length >= limit) return ui.notify("Memory full. Forget a fact first.", "warning");
					const question = `Save this ${category === title ? "fact" : category.toLowerCase()} for this project and share it with the model on relevant turns?\n${fact}`;
					if (!(await ui.confirm(title, question))) return;
					next = [
						...facts,
						recordProjectFact({
							id: randomBytes(6).toString("hex"),
							title: category,
							fact,
							evidence,
							verified: true,
							provenance: {
								agent: "user",
								activity: `/memory ${verb}`,
								recordedAt: new Date().toISOString(),
							},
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
					const action =
						command === "review" ? await ui.select(describeFact(entry), ["Re-confirm", "Forget"]) : "Forget";
					if (action === "Re-confirm") {
						if (
							!(await ui.confirm(
								title,
								`Still accurate and OK to share on relevant turns?\n${describeFact(entry)}`,
							))
						)
							return;
					} else if (action === "Forget") {
						if (!(await ui.confirm(title, `Forget ${entry.id}: ${describeFact(entry)}?`))) return;
					} else return;
					next = facts.filter((item) => item !== entry);
					// Recall breaks ties by insertion order, so a renewed fact belongs at the end.
					if (action === "Re-confirm")
						next.push(
							recordProjectFact({
								...entry,
								provenance: {
									agent: "user",
									activity: "/memory review",
									recordedAt: new Date().toISOString(),
								},
							}),
						);
				} else if (command === "clear") {
					if (!(await ui.confirm(title, `Forget all ${facts.length} facts for this project?`))) return;
					next = [];
				} else {
					return ui.notify(`Usage: /memory ${usage}`, "warning");
				}
				updatePrivateStore(
					path,
					() => memoryPath(ctx.cwd),
					() => {
						// A concurrent re-confirmation can change only the timestamp.
						const current = load(path);
						if (
							current.length !== facts.length ||
							current.some(
								(entry, i) =>
									entry.id !== facts[i].id ||
									entry.fact !== facts[i].fact ||
									entry.title !== facts[i].title ||
									entry.recordedAt !== facts[i].recordedAt,
							)
						)
							throw new Error("Memory changed");
						return { facts: next };
					},
				);
				ui.notify(`Project memory updated (${next.length}/${limit}).`, "info");
			} catch {
				ui.notify("Project memory unavailable or changed. Check private storage and retry.", "error");
			}
		},
	});
	return recall;
}

function describeFact(entry: ProjectFact): string {
	return entry.title === title ? entry.fact : `[${entry.title}] ${entry.fact}`;
}

async function selectFact(facts: ProjectFact[], ui: ExtensionUIContext): Promise<ProjectFact | undefined> {
	if (!facts.length) {
		ui.notify("No project facts to review.", "info");
		return;
	}
	const rows = facts.map((entry) => {
		const { id, recordedAt } = entry;
		const time = Date.parse(recordedAt);
		const date = Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : "Unknown date";
		return `${date} · ${id}: ${describeFact(entry)}`;
	});
	const selected = await ui.select("Review project facts · oldest confirmation first", rows);
	return selected ? facts[rows.indexOf(selected)] : undefined;
}

// Reject rather than persist redacted fragments. Consent and private storage, not keyword filtering, establish provenance.
export function safeProjectNote(text: string): boolean {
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

function matches(facts: ProjectFact[], topics: Set<string>): ProjectFact[] {
	return facts
		.toReversed()
		.map((entry) => ({
			entry,
			score: [...terms(entry.fact)].filter((word) => topics.has(word)).length,
		}))
		.filter((item) => item.score > 0)
		.sort((a, b) => b.score - a.score)
		.map((item) => item.entry);
}

function recall(cwd: string, prompt: string): string {
	const query = prompt.slice(0, 4096).trim();
	if (/^[/!]/.test(query)) return "";
	const topics = terms(query);
	if (!topics.size) return "";
	try {
		return formatProjectFactsForPrompt(matches(load(memoryPath(cwd)), topics).slice(0, 3));
	} catch {
		// Missing permissions or corrupt memory must not break ordinary prompts.
		return "";
	}
}

export function memoryPath(
	cwd: string,
	directory: "project-memory" | "project-checkpoints" = "project-memory",
): string {
	const project = realpathSync(cwd);
	const agent = getAgentDir();
	if (!isAbsolute(agent)) throw new Error("Relative agent directory");
	// Resolve symlinked parents even before first use, before creating directories or asking for consent.
	let ancestor = agent;
	while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
		const parent = dirname(ancestor);
		if (parent === ancestor) throw new Error("Missing storage root");
		ancestor = parent;
	}
	const resolved = realpathSync(ancestor);
	const root = join(resolved, relative(ancestor, agent));
	// Keep the cwd as the store key, but exclude every enclosing checkout, including worktrees with a .git file.
	let boundary = project;
	for (let parent = dirname(project); ; parent = dirname(parent)) {
		if (lstatSync(join(parent, ".git"), { throwIfNoEntry: false })) boundary = parent;
		if (dirname(parent) === parent) break;
	}
	// Windows relative() folds case even for distinct siblings. Check directory identity on both sides of storage links.
	const checkout = statSync(boundary, { bigint: true });
	for (const start of ancestor === resolved ? [ancestor] : [ancestor, resolved]) {
		for (let current = start; ; current = dirname(current)) {
			const entry = statSync(current, { bigint: true });
			if (entry.dev === checkout.dev && entry.ino === checkout.ino) throw new Error("Project-local agent directory");
			if (dirname(current) === current) break;
		}
	}
	const dir = join(root, directory);
	const stat = lstatSync(dir, { throwIfNoEntry: false });
	if (stat && (!stat.isDirectory() || (process.platform !== "win32" && stat.mode & 0o077)))
		throw new Error("Unsafe memory directory");
	return join(dir, `${createHash("sha256").update(project).digest("hex")}.json`);
}

export function readPrivateStore(path: string): unknown {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return undefined;
	if (!stat.isFile() || stat.size > 64 * 1024 || (process.platform !== "win32" && stat.mode & 0o077))
		throw new Error("Unsafe memory file");
	return JSON.parse(readFileSync(path, "utf8"));
}

function load(path: string): ProjectFact[] {
	const data = readPrivateStore(path);
	if (data === undefined) return [];
	if (!store.check(data)) throw new Error("Invalid memory");
	const ids = new Set<string>();
	const seen = new Set<string>();
	for (const { id, fact } of data.facts) {
		const key = fact.toLowerCase();
		if (!safeProjectNote(fact) || ids.has(id) || seen.has(key)) throw new Error("Invalid project fact");
		ids.add(id);
		seen.add(key);
	}
	return data.facts;
}

/** Recheck the resolved destination and serialize read-modify-write under an exclusive lock. */
export function updatePrivateStore(path: string, resolvePath: () => string, update: () => object): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const target = resolvePath();
	if (target !== join(realpathSync(dirname(path)), basename(path))) throw new Error("Memory directory changed");
	const lock = `${path}.lock`;
	const fd = openSync(lock, "wx", 0o600);
	try {
		try {
			const data = `${JSON.stringify(update())}\n`;
			if (Buffer.byteLength(data) > 64 * 1024) throw new Error("Private storage full");
			writeFileSync(fd, data);
		} finally {
			closeSync(fd);
		}
		renameSync(lock, path);
	} catch (error) {
		unlinkSync(lock);
		throw error;
	}
}
