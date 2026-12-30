// Lightweight deterministic mutation check: temporarily flip 1 operator/boolean and verify tests fail.
import { readFileSync, writeFileSync } from "node:fs";

export interface CodeMutation {
	kind: "boolean_flip" | "equality_flip" | "comparison_flip";
	line: number;
	original: string;
	mutated: string;
	mutatedSource: string;
}

export type MutationCheckResult =
	| { kind: "killed"; mutation: CodeMutation; detail: string }
	| { kind: "survived"; mutation: CodeMutation; detail: string }
	| { kind: "no_candidate"; detail: string };

const MUTATION_RULES: ReadonlyArray<{
	kind: CodeMutation["kind"];
	regex: RegExp;
	replace: (match: string) => string;
}> = [
	{ kind: "equality_flip", regex: /===/, replace: () => "!==" },
	{ kind: "equality_flip", regex: /!==/, replace: () => "===" },
	{ kind: "comparison_flip", regex: />=/, replace: () => "<" },
	{ kind: "comparison_flip", regex: /<=/, replace: () => ">" },
	{ kind: "boolean_flip", regex: /\btrue\b/, replace: () => "false" },
	{ kind: "boolean_flip", regex: /\bfalse\b/, replace: () => "true" },
];

/** Propose one safe, deterministic mutation on a non-comment executable line of source code. */
export function proposeSingleMutation(source: string): CodeMutation | undefined {
	const lines = source.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const trimmed = line.trim();
		if (
			!trimmed ||
			trimmed.startsWith("//") ||
			trimmed.startsWith("*") ||
			trimmed.startsWith("/*") ||
			trimmed.startsWith("import ") ||
			trimmed.startsWith("export type ")
		) {
			continue;
		}
		for (const rule of MUTATION_RULES) {
			const match = rule.regex.exec(line);
			if (!match) continue;
			const mutatedLine = line.replace(rule.regex, rule.replace(match[0]));
			if (mutatedLine === line) continue;
			const nextLines = [...lines];
			nextLines[i] = mutatedLine;
			return {
				kind: rule.kind,
				line: i + 1,
				original: trimmed,
				mutated: mutatedLine.trim(),
				mutatedSource: nextLines.join("\n"),
			};
		}
	}
	return undefined;
}

/**
 * Apply one temporary mutation to `filePath` (inside an isolated worktree), run `runTests`,
 * and ALWAYS restore the exact original file contents in `finally`.
 * - If tests FAIL (`ok: false`), the mutation was **killed** (tests are effective).
 * - If tests still PASS (`ok: true`), the mutation **survived** (tests are too weak).
 */
export async function runMutationCheck(
	filePath: string,
	runTests: () => Promise<{ ok: boolean; output?: string }>,
): Promise<MutationCheckResult> {
	const original = readFileSync(filePath, "utf8");
	const mutation = proposeSingleMutation(original);
	if (!mutation) {
		return { kind: "no_candidate", detail: `No safe mutation candidate found in ${filePath}.` };
	}

	try {
		writeFileSync(filePath, mutation.mutatedSource, "utf8");
		const testResult = await runTests();
		if (!testResult.ok) {
			return {
				kind: "killed",
				mutation,
				detail: `Mutation killed at line ${mutation.line} (${mutation.kind}): tests failed as expected.`,
			};
		}
		return {
			kind: "survived",
			mutation,
			detail: `Mutation SURVIVED at line ${mutation.line} (${mutation.kind}: "${mutation.original}" -> "${mutation.mutated}"): tests still passed.`,
		};
	} finally {
		writeFileSync(filePath, original, "utf8");
	}
}
