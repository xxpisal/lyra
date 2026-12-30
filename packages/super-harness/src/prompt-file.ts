// Bound each prompt input to one workspace snapshot; commands and execution gates always read directly.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Reuse a successful parse while the file path and raw contents stay the same. */
export function promptFile<T>(relativePath: string, read: (cwd: string) => T | undefined) {
	let last: { path: string; raw: string; value: T } | undefined;
	return (cwd: string): T | undefined => {
		const path = resolve(cwd, relativePath);
		let raw: string;
		try {
			raw = readFileSync(path, "utf8");
		} catch {
			// Match the prompt loaders' treatment of inaccessible files and broken links.
			last = undefined;
			return undefined;
		}
		if (last?.path === path && last.raw === raw) return last.value;
		last = undefined;
		const value = read(cwd);
		if (value !== undefined) last = { path, raw, value };
		return value;
	};
}
