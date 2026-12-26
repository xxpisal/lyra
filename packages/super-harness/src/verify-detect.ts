/** Zero-config auto-detection of project verification commands (lint, typecheck, test, build). */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
	const commands: DetectedVerifyCommand[] = [];

	const pkgPath = join(cwd, "package.json");
	if (existsSync(pkgPath)) {
		try {
			const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { scripts?: Record<string, unknown> };
			const scripts = pkg.scripts ?? {};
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
		} catch {
			// Ignore malformed package.json.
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

	const pyprojectPath = join(cwd, "pyproject.toml");
	if (existsSync(pyprojectPath)) {
		try {
			const raw = readFileSync(pyprojectPath, "utf-8");
			if (/ruff/i.test(raw)) {
				commands.push({ kind: "lint", command: "ruff check .", source: "pyproject.toml" });
			}
			if (/mypy/i.test(raw)) {
				commands.push({ kind: "typecheck", command: "mypy .", source: "pyproject.toml" });
			}
			if (/pytest/i.test(raw)) {
				commands.push({ kind: "test", command: "pytest", source: "pyproject.toml" });
			}
		} catch {
			// Ignore unreadable pyproject.toml.
		}
	}

	return commands;
}

/** Format detected verification commands into a compact prompt section. */
export function formatDetectedVerifyForPrompt(commands: readonly DetectedVerifyCommand[]): string {
	if (commands.length === 0) return "";
	return commands.map((c) => `- ${c.kind}: \`${c.command}\` (${c.source})`).join("\n");
}
