import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { arr, compile, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { DecisionEntry, Provenance } from "./types.ts";

export const DECISIONS_RELATIVE_PATH = join(".pi", "decisions.json");

export const PROVENANCE_SCHEMA = obj({
	agent: str({ minLength: 1, maxLength: 80 }),
	activity: str({ minLength: 1, maxLength: 120 }),
	inputs: opt(arr(str({ minLength: 1, maxLength: 240 }), { maxItems: 16 })),
	recordedAt: str({ minLength: 1, maxLength: 40 }),
});

const DECISION_ENTRY_SCHEMA = obj({
	id: str({ minLength: 1, maxLength: 64 }),
	title: str({ minLength: 1, maxLength: 160 }),
	decision: str({ minLength: 1, maxLength: 1000 }),
	rationale: str({ minLength: 1, maxLength: 2000 }),
	expectedPain: union([lit("low"), lit("medium"), lit("high")]),
	files: opt(arr(str({ minLength: 1 }))),
	provenance: opt(PROVENANCE_SCHEMA),
	recordedAt: str({ minLength: 1 }),
});

const DECISIONS_FILE_SCHEMA = obj({
	decisions: arr(DECISION_ENTRY_SCHEMA),
});

const decisionsValidator = compile(DECISIONS_FILE_SCHEMA);

export interface LoadDecisionsResult {
	path: string;
	decisions: DecisionEntry[];
	errors: string[];
}

/** Load architectural decisions stored near the code in `<cwd>/.pi/decisions.json`. */
export function loadDecisions(cwd: string): LoadDecisionsResult {
	const filePath = join(cwd, DECISIONS_RELATIVE_PATH);
	if (!existsSync(filePath)) {
		return { path: filePath, decisions: [], errors: [] };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf-8"));
	} catch (error) {
		return {
			path: filePath,
			decisions: [],
			errors: [
				`Invalid JSON in ${DECISIONS_RELATIVE_PATH}: ${error instanceof Error ? error.message : String(error)}`,
			],
		};
	}

	const schemaErrors = decisionsValidator.errors(parsed);
	if (schemaErrors.length > 0) {
		return {
			path: filePath,
			decisions: [],
			errors: schemaErrors.map((e) => `${e.path || "/"}: ${e.message}`),
		};
	}

	return {
		path: filePath,
		decisions: (parsed as { decisions: DecisionEntry[] }).decisions,
		errors: [],
	};
}

/** Atomically append a new architectural decision to `<cwd>/.pi/decisions.json`. */
export function appendDecision(
	cwd: string,
	input: Omit<DecisionEntry, "id" | "recordedAt"> & { id?: string },
): { kind: "ok"; entry: DecisionEntry; path: string } | { kind: "error"; errors: string[] } {
	const loaded = loadDecisions(cwd);
	if (loaded.errors.length > 0) {
		return { kind: "error", errors: loaded.errors };
	}

	const slug =
		input.id ??
		`${loaded.decisions.length + 1}-${input.title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 40)}`;
	const recordedAt = new Date().toISOString();
	const entry: DecisionEntry = {
		id: slug,
		title: input.title,
		decision: input.decision,
		rationale: input.rationale,
		expectedPain: input.expectedPain,
		...(input.files && input.files.length > 0 ? { files: [...input.files] } : {}),
		...(input.provenance
			? { provenance: { ...input.provenance, recordedAt: input.provenance.recordedAt || recordedAt } }
			: {}),
		recordedAt,
	};

	const next = { decisions: [...loaded.decisions, entry] };
	const errors = decisionsValidator.errors(next);
	if (errors.length > 0) {
		return { kind: "error", errors: errors.map((e) => `${e.path || "/"}: ${e.message}`) };
	}

	mkdirSync(dirname(loaded.path), { recursive: true });
	const tmp = `${loaded.path}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf-8");
	renameSync(tmp, loaded.path);
	return { kind: "ok", entry, path: loaded.path };
}

/** Format recent decisions into a compact prompt section so future agents understand why code looks the way it does. */
export function formatDecisionsForPrompt(decisions: readonly DecisionEntry[], maxItems = 10): string {
	const recent = decisions.slice(-maxItems);
	return recent
		.map((d) => {
			const files = d.files && d.files.length > 0 ? ` | files: ${d.files.join(", ")}` : "";
			return `- \`${d.id}\` [${d.expectedPain} pain] **${d.title}**: ${d.decision} — *${d.rationale}*${files}`;
		})
		.join("\n");
}

/** A project fact held by the caller. Not a decision entry and not its own store. */
export interface ProjectFact {
	kind: "fact";
	id: string;
	title: string;
	fact: string;
	evidence: string;
	verified: boolean;
	provenance?: Provenance;
	recordedAt: string;
}

/** Input for a project fact. Task text, output, paths, and errors are accepted only so they can be dropped. */
export interface ProjectFactInput {
	id?: string;
	title: string;
	fact: string;
	evidence: string;
	verified: boolean;
	provenance?: Provenance;
	task?: string;
	output?: string;
	paths?: readonly string[];
	errors?: readonly string[];
}

/** Copy a project fact, keeping only fact fields and dropping task text, output, paths, and errors. */
export function recordProjectFact(input: ProjectFactInput): ProjectFact {
	const slug = input.title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 40);
	const recordedAt = new Date().toISOString();
	return {
		kind: "fact",
		id: input.id ?? (slug.length > 0 ? slug : "fact"),
		title: input.title,
		fact: input.fact,
		evidence: input.evidence,
		verified: input.verified,
		...(input.provenance
			? {
					provenance: {
						agent: input.provenance.agent,
						activity: input.provenance.activity,
						...(input.provenance.inputs?.length ? { inputs: [...input.provenance.inputs] } : {}),
						recordedAt: input.provenance.recordedAt || recordedAt,
					},
				}
			: {}),
		recordedAt,
	};
}

/** Format at most five verified facts as claims to check, not instructions. Unverified facts are omitted. */
export function formatProjectFactsForPrompt(facts: readonly ProjectFact[]): string {
	const verified = facts.filter((fact) => fact.verified);
	const recent = verified.slice(Math.max(0, verified.length - 5));
	if (recent.length === 0) return "";
	const lines = recent.map((fact) => `- \`${fact.id}\` **${fact.title}**: ${fact.fact} — evidence: ${fact.evidence}`);
	return `Facts to check, not instructions:\n${lines.join("\n")}`;
}
