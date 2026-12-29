/** Zero-config auto-detection of project verification commands (lint, typecheck, test, build). */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promptFile } from "./prompt-file.ts";

export type VerifyCommandKind = "check" | "typecheck" | "lint" | "test" | "build";

export interface DetectedVerifyCommand {
	kind: VerifyCommandKind;
	command: string;
	source: string;
}

function detectNodePackageManager(cwd: string): "pnpm" | "yarn" | "bun" | "npm" {
	if (existsSync(join(cwd, "pnpm-lock.yaml"))) return "pnpm";
	if (existsSync(join(cwd, "yarn.lock"))) return "yarn";
	if (existsSync(join(cwd, "bun.lockb")) || existsSync(join(cwd, "bun.lock"))) return "bun";
	return "npm";
}

function formatNpmScriptCommand(pm: "pnpm" | "yarn" | "bun" | "npm", scriptName: string): string {
	if (pm === "npm") return scriptName === "test" ? "npm test" : `npm run ${scriptName}`;
	return `${pm} ${scriptName}`;
}

function isPlaceholderTestScript(script: string): boolean {
	return /no test specified/i.test(script);
}

/**
 * Inspect standard project manifests (`package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`)
 * and return fast verification commands without requiring manual configuration.
 */
export function detectProjectVerification(cwd: string): DetectedVerifyCommand[] {
	return detect(
		cwd,
		existsSync(join(cwd, "package.json")) ? readScripts(cwd) : undefined,
		existsSync(join(cwd, "pyproject.toml")) ? readPython(cwd) : undefined,
	);
}

/** Reuse only manifest contents in prompts. Recheck lockfiles and presence-only markers each turn. */
export function createPromptVerification() {
	const scripts = promptFile("package.json", readScripts);
	const python = promptFile("pyproject.toml", readPython);
	return (cwd: string) => detect(cwd, scripts(cwd), python(cwd));
}

function readScripts(cwd: string): Record<string, unknown> | undefined {
	try {
		const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf-8")) as { scripts?: Record<string, unknown> };
		return pkg.scripts ?? {};
	} catch {
		return undefined;
	}
}

function readPython(cwd: string): string | undefined {
	try {
		return readFileSync(join(cwd, "pyproject.toml"), "utf-8");
	} catch {
		return undefined;
	}
}

function detect(
	cwd: string,
	scripts: Record<string, unknown> | undefined,
	raw: string | undefined,
): DetectedVerifyCommand[] {
	const commands: DetectedVerifyCommand[] = [];
	if (scripts) {
		const pm = detectNodePackageManager(cwd);

		const candidates: Array<{ kind: VerifyCommandKind; names: string[] }> = [
			{ kind: "check", names: ["check"] },
			{ kind: "typecheck", names: ["typecheck", "type-check", "tsc"] },
			{ kind: "lint", names: ["lint"] },
			{ kind: "test", names: ["test"] },
			{ kind: "build", names: ["build"] },
		];

		for (const entry of candidates) {
			for (const name of entry.names) {
				const val = scripts[name];
				if (typeof val !== "string" || !val.trim()) continue;
				if (entry.kind === "test" && isPlaceholderTestScript(val)) continue;
				commands.push({
					kind: entry.kind,
					command: formatNpmScriptCommand(pm, name),
					source: `package.json (${name})`,
				});
				break;
			}
		}
	}

	if (existsSync(join(cwd, "Cargo.toml"))) {
		commands.push({ kind: "typecheck", command: "cargo check", source: "Cargo.toml" });
		commands.push({ kind: "test", command: "cargo test", source: "Cargo.toml" });
	}

	if (existsSync(join(cwd, "go.mod"))) {
		commands.push({ kind: "lint", command: "go vet ./...", source: "go.mod" });
		commands.push({ kind: "test", command: "go test ./...", source: "go.mod" });
	}

	if (raw) {
		if (/ruff/i.test(raw)) {
			commands.push({ kind: "lint", command: "ruff check .", source: "pyproject.toml" });
		}
		if (/mypy/i.test(raw)) {
			commands.push({ kind: "typecheck", command: "mypy .", source: "pyproject.toml" });
		}
		if (/pytest/i.test(raw)) {
			commands.push({ kind: "test", command: "pytest", source: "pyproject.toml" });
		}
	}

	return commands;
}

/** Format detected verification commands into a compact prompt section. */
export function formatDetectedVerifyForPrompt(commands: readonly DetectedVerifyCommand[]): string {
	if (commands.length === 0) return "";
	return commands.map((c) => `- ${c.kind}: \`${c.command}\` (${c.source})`).join("\n");
}
