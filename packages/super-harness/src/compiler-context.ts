// Deterministic compiler & graph context pack: exact tsc diagnostics + importers/callers in 1 turn.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import { scanProject } from "./project-graph.ts";

export interface CompilerDiagnostic {
	file: string;
	line: number;
	col: number;
	code: string;
	message: string;
}

export interface FileContextPack {
	target: string;
	imports: string[];
	importers: string[];
	relatedTests: string[];
	diagnostics: CompilerDiagnostic[];
}

const TSC_DIAG_RE = /^(.+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.+)$/;

/** Parse `tsc --noEmit` stdout into structured diagnostics. */
export function parseTscDiagnostics(output: string, cwd?: string): CompilerDiagnostic[] {
	const results: CompilerDiagnostic[] = [];
	for (const rawLine of output.split("\n")) {
		const match = TSC_DIAG_RE.exec(rawLine.trim());
		if (!match) continue;
		const [, rawFile, lineStr, colStr, code, message] = match;
		const file = cwd ? relative(cwd, resolve(cwd, rawFile)) : rawFile;
		results.push({
			file,
			line: Number(lineStr),
			col: Number(colStr),
			code,
			message: message.trim(),
		});
	}
	return results;
}

/** Run `tsc --noEmit` safely (optional override for offline tests) and return parsed diagnostics. */
export function collectTscDiagnostics(cwd: string, runTsc?: (cwd: string) => string): CompilerDiagnostic[] {
	if (runTsc) return parseTscDiagnostics(runTsc(cwd), cwd);
	try {
		execFileSync("npx", ["tsc", "--noEmit", "--pretty", "false"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 30_000,
		});
		return [];
	} catch (error) {
		const err = error as { stdout?: string; stderr?: string };
		return parseTscDiagnostics(`${err.stdout ?? ""}\n${err.stderr ?? ""}`, cwd);
	}
}

/** Build a 1-turn deterministic context pack for a target file: imports, callers, related tests, and tsc errors. */
export async function buildCompilerContextPack(
	cwd: string,
	targetPath: string,
	options: { runTsc?: (cwd: string) => string; maxDiagnostics?: number } = {},
): Promise<FileContextPack> {
	const canonicalRoot = realpathSync(cwd);
	const graph = await scanProject(canonicalRoot);
	const normalized = relative(canonicalRoot, resolve(canonicalRoot, targetPath));
	const node = graph.files.get(normalized);
	const imports = node ? [...node.imports].map((f) => f.path).sort() : [];
	const importers = node ? [...node.importers].map((f) => f.path).sort() : [];
	const relatedTests = node
		? [...node.importers]
				.filter((f) => f.test)
				.map((f) => f.path)
				.sort()
		: [];

	const allDiags = collectTscDiagnostics(canonicalRoot, options.runTsc);
	const relevantFiles = new Set([normalized, ...importers]);
	const diagnostics = allDiags.filter((d) => relevantFiles.has(d.file)).slice(0, options.maxDiagnostics ?? 20);

	return { target: normalized, imports, importers, relatedTests, diagnostics };
}

/** Format a FileContextPack compactly for LLM prompt injection. */
export function formatCompilerContextPack(pack: FileContextPack): string {
	const lines = [
		`Compiler context for ${pack.target}:`,
		`- Imports (${pack.imports.length}): ${pack.imports.slice(0, 10).join(", ") || "none"}`,
		`- Importers/callers (${pack.importers.length}): ${pack.importers.slice(0, 10).join(", ") || "none"}`,
		`- Related tests (${pack.relatedTests.length}): ${pack.relatedTests.slice(0, 8).join(", ") || "none"}`,
	];
	if (pack.diagnostics.length > 0) {
		lines.push(`- TypeScript diagnostics (${pack.diagnostics.length}):`);
		for (const d of pack.diagnostics) {
			lines.push(`  • ${d.file}:${d.line}:${d.col} [${d.code}] ${d.message}`);
		}
	} else {
		lines.push("- TypeScript diagnostics: 0 errors");
	}
	return lines.join("\n");
}
