// Bound each prompt input to one workspace snapshot; commands and execution gates always read directly.
import { type BigIntStats, statSync } from "node:fs";
import { resolve } from "node:path";

/** Reuse a successful read while the file identity, content and metadata timestamps match. */
export function promptFile<T>(relativePath: string, read: (cwd: string) => T | undefined) {
	let last: { path: string; stat: BigIntStats; value: T } | undefined;
	return (cwd: string): T | undefined => {
		const path = resolve(cwd, relativePath);
		let stat: BigIntStats | undefined;
		try {
			stat = statSync(path, { bigint: true, throwIfNoEntry: false });
		} catch {
			// Match the prompt loaders' treatment of inaccessible files and broken links.
		}
		if (!stat?.isFile()) {
			last = undefined;
			return undefined;
		}
		if (
			last?.path === path &&
			last.stat.dev === stat.dev &&
			last.stat.ino === stat.ino &&
			last.stat.size === stat.size &&
			last.stat.mtimeNs === stat.mtimeNs &&
			last.stat.ctimeNs === stat.ctimeNs
		)
			return last.value;
		last = undefined;
		const value = read(cwd);
		if (value !== undefined) last = { path, stat, value };
		return value;
	};
}
