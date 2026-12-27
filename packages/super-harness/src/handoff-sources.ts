import { type BigIntStats, constants } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { redactSecrets } from "./secrets.ts";

/** One attempt's displayed text. Never serialize this map into a handoff or audit record. */
export type HandoffSources = Map<string, string>;

const MAX_BYTES = 16 * 1024;
const MAX_FILES = 16;
// Empty reads are never evidence. Keep this marker until the attempt ends, even under eviction pressure.
const EXCLUDED = "";
const notice =
	/\[cut:|prompt injection firewall|\[output blocked by input firewall|\[showing lines |\[line \d+ is .*exceeds |\[\d+ more lines in file|read image file |image omitted:|unsupported image|\[redacted|\[same displayed text|\[truncated/i;

const restricted =
	/^(?:con|prn|aux|nul|com\d|lpt\d|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?)(?:\.|$)|\.(?:env|key|pem|p12|pfx|ppk|jks)(?:\.|$)/i;

function safePath(path: string): boolean {
	if (path.length > 256) return false;
	return path.split("/").every((part) => /^[\w-][\w.-]*$/.test(part) && !part.endsWith(".") && !restricted.test(part));
}

/** Retain only recent, complete reads; conflicting results have no reliable ordering. */
export function observeHandoffRead(
	sources: HandoffSources,
	args: Record<string, unknown>,
	result: ToolResultMessage,
): void {
	const { path } = args;
	if (typeof path !== "string" || !safePath(path)) return;
	const previous = sources.get(path);
	if (previous === EXCLUDED) return;
	// A partial or failed read also makes earlier evidence ambiguous.
	if (previous !== undefined) sources.set(path, EXCLUDED);
	const block = result.content[0];
	if (
		Object.keys(args).some((key) => key !== "path") ||
		result.toolName !== "read" ||
		result.isError ||
		result.details !== undefined ||
		result.nestedCalls !== undefined ||
		result.content.length !== 1 ||
		block.type !== "text"
	) {
		return;
	}
	const text = block.text;
	if (
		text.length > MAX_BYTES ||
		Buffer.byteLength(text) > MAX_BYTES ||
		!text.trim() ||
		text.includes("\0") ||
		notice.test(text) ||
		redactSecrets(text).redacted
	) {
		return;
	}

	if (previous !== undefined && previous !== text) return;
	sources.delete(path);
	sources.set(path, text);
	if (sources.size > MAX_FILES) {
		for (const [name, value] of sources) {
			if (value === EXCLUDED) continue;
			sources.delete(name);
			break;
		}
	}
}

/** Select exact inline citations in note order, never paths inferred from prose. */
export function citedSources(sources: HandoffSources, note: string): HandoffSources {
	const cited: HandoffSources = new Map();
	for (const [, span] of note.matchAll(/(?<![`\\])`([^`\r\n]*)`(?!`)/g)) {
		const path = span.replace(/:[1-9]\d*$/, "");
		const text = sources.get(path);
		if (text && safePath(path)) cited.set(path, text);
		if (cited.size === 4) break;
	}
	return cited;
}

/** Describe freshness without exposing displayed text, disk contents or error details. */
export async function describeHandoffSources(cwd: string, sources: HandoffSources): Promise<string> {
	const lines: string[] = [];
	for (const [path, text] of sources) {
		if (text === EXCLUDED || !safePath(path)) continue;
		const matches = await matchesFile(cwd, path, text).catch(() => false);
		lines.push(`${matches ? "Source matches" : "Recheck source"}: ${path}`);
	}
	if (!lines.length) return "";
	return `Handoff freshness (source text only; not verification of conclusions). Always independently verify risky work.\n${lines.join("\n")}`;
}

async function matchesFile(cwd: string, path: string, text: string): Promise<boolean> {
	if (text.length > MAX_BYTES || Buffer.byteLength(text) > MAX_BYTES) return false;
	const linux = process.platform === "linux";
	// Node does not expose these flags on every platform. Never silently open without them.
	if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK || (linux && !constants.O_DIRECTORY)) return false;
	const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
	const expected = Buffer.from(text);
	const root = await realpath(cwd);
	const file = join(root, path);
	const directories: { name: string; stat: BigIntStats }[] = [];
	const handles: FileHandle[] = [];
	try {
		let name = root;
		let lookup = root;
		for (const part of path.split("/")) {
			const stat = await lstat(lookup, { bigint: true });
			if (!stat.isDirectory()) return false;
			directories.push({ name, stat });
			if (linux) {
				// Node has no openat. Resolve only one component beneath each pinned directory.
				const dir = await open(lookup, flags | constants.O_DIRECTORY);
				handles.push(dir);
				if (!sameIdentity(stat, await dir.stat({ bigint: true }))) return false;
				lookup = `/proc/self/fd/${dir.fd}`;
			}
			lookup = join(lookup, part);
			name = join(name, part);
		}
		const before = await lstat(lookup, { bigint: true });
		if (!before.isFile() || before.size !== BigInt(expected.length)) return false;
		const handle = await open(lookup, flags);
		handles.push(handle);
		if (!sameFile(before, await handle.stat({ bigint: true }))) return false;

		// A pinned descriptor can still point to a file no longer named by the citation.
		async function stillNamed(): Promise<boolean> {
			if ((await realpath(cwd)) !== root || (await realpath(file)) !== file) return false;
			for (const directory of directories) {
				if (!sameIdentity(directory.stat, await lstat(directory.name, { bigint: true }))) return false;
			}
			return sameFile(before, await lstat(file, { bigint: true }));
		}

		if (!(await stillNamed())) return false;
		const bytes = Buffer.alloc(expected.length + 1);
		const { bytesRead } = await handle.read(bytes);
		return bytesRead === expected.length && bytes.subarray(0, bytesRead).equals(expected) && (await stillNamed());
	} finally {
		await Promise.all(handles.map((handle) => handle.close()));
	}
}

function sameIdentity(before: BigIntStats, after: BigIntStats): boolean {
	return before.ino !== 0n && before.dev === after.dev && before.ino === after.ino;
}

function sameFile(before: BigIntStats, after: BigIntStats): boolean {
	return (
		after.isFile() && sameIdentity(before, after) && before.size === after.size && before.ctimeNs === after.ctimeNs
	);
}
