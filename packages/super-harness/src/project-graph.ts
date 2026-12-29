// Read a bounded workspace snapshot. Only directory entries become source paths, never import strings or command args.
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { redactSecrets } from "./secrets.ts";

export interface ProjectFile {
	path: string;
	test: boolean;
	imports: Set<ProjectFile>;
	importers: Set<ProjectFile>;
}

export interface ProjectGraph {
	files: Map<string, ProjectFile>;
	edges: number;
	unresolved: number;
	partial: boolean;
}

const ignored = new Set(["node_modules", "dist", "build", "out", "coverage", "vendor", "target", "bower_components"]);
const extensions = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"];
const maxBytes = 256 * 1024;

/** A clean project-relative path for exact lookups and terminal display. */
export function projectPath(input: string): string | undefined {
	const path = input.replace(/^\.\//, "");
	if (
		!path ||
		path.length > 256 ||
		/[:\\*?]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(path) ||
		path.split("/").some((part) => !part || part.startsWith(".")) ||
		redactSecrets(path).redacted
	)
		return;
	return path;
}

/** Build both directions afresh under a canonical root, with no project execution or external resolution. */
export async function scanProject(root: string): Promise<ProjectGraph> {
	const graph: ProjectGraph = { files: new Map(), edges: 0, unresolved: 0, partial: false };
	const paths = await sourcePaths(root, graph);
	const budget = { bytes: 64 * 1024 * 1024 };
	let remaining = 100_000;
	const pending = new Map<ProjectFile, string[]>();
	for (const path of paths.sort()) {
		if (!remaining || !budget.bytes) {
			graph.partial = true;
			break;
		}
		const text = await readText(join(root, path), budget).catch(() => undefined);
		if (text === undefined) {
			graph.partial = true;
			continue;
		}
		const file: ProjectFile = {
			path,
			test: /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^.]+$/i.test(path),
			imports: new Set(),
			importers: new Set(),
		};
		graph.files.set(path, file);
		const requests: string[] = [];
		for (const request of relativeImports(text)) {
			if (requests.length >= 512 || !remaining) {
				graph.partial = true;
				break;
			}
			remaining--;
			if (request.length > 512) graph.unresolved++;
			else requests.push(request);
		}
		pending.set(file, requests);
	}
	for (const [file, requests] of pending) {
		for (const request of requests) {
			const target = resolveImport(graph.files, posix.join(posix.dirname(file.path), request));
			if (!target) graph.unresolved++;
			else {
				file.imports.add(target);
				target.importers.add(file);
			}
		}
		graph.edges += file.imports.size;
	}
	return graph;
}

async function sourcePaths(root: string, graph: ProjectGraph): Promise<string[]> {
	const paths: string[] = [];
	const dirs = [""];
	let entries = 0;
	// A recursive readdir would allocate the entire tree before we could enforce limits.
	for (const dir of dirs) {
		const parent = join(root, dir);
		try {
			if ((await realpath(parent)) !== parent) {
				graph.partial = true;
				continue;
			}
			for await (const entry of await opendir(parent)) {
				if (++entries > 32_768) {
					graph.partial = true;
					return paths;
				}
				if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
				const path = dir ? `${dir}/${entry.name}` : entry.name;
				if (entry.isDirectory()) {
					if (ignored.has(entry.name.toLowerCase())) continue;
					if (dirs.length >= 2048 || !projectPath(path)) graph.partial = true;
					else dirs.push(path);
				} else if (
					entry.isFile() &&
					extensions.includes(posix.extname(path)) &&
					!/\.(?:min|generated)\.[^.]+$/.test(path)
				) {
					if (paths.length >= 8192 || !projectPath(path)) graph.partial = true;
					else paths.push(path);
				}
			}
		} catch {
			graph.partial = true;
		}
	}
	return paths;
}

/** Missing metadata is optional; unsafe, oversized and malformed metadata must not look like an empty policy. */
export async function projectJson(root: string, name: "architecture.json" | "feature-map.json"): Promise<unknown> {
	try {
		const dir = join(root, ".pi");
		if (!(await lstat(dir)).isDirectory()) return null;
		const text = await readText(join(dir, name), { bytes: maxBytes });
		return text === undefined ? null : JSON.parse(text);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		return null;
	}
}

async function readText(path: string, budget: { bytes: number }): Promise<string | undefined> {
	const stat = await lstat(path);
	if (
		!stat.isFile() ||
		stat.nlink !== 1 ||
		stat.size > Math.min(maxBytes, budget.bytes) ||
		(await realpath(path)) !== path
	)
		return;
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const current = await file.stat();
		if (stat.dev !== current.dev || stat.ino !== current.ino || stat.size !== current.size || !current.isFile())
			return;
		budget.bytes -= stat.size;
		const data = Buffer.alloc(stat.size + 1);
		const { bytesRead } = await file.read(data);
		if (bytesRead !== stat.size || data.subarray(0, bytesRead).includes(0)) return;
		return new TextDecoder("utf8", { fatal: true }).decode(data.subarray(0, bytesRead));
	} finally {
		await file.close();
	}
}

// Lexical, not a parser. Skip comments and quoted text (including template bodies) as whole tokens.
function* relativeImports(text: string): Generator<string> {
	const tokens =
		/\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\r\n])*"?|'(?:\\[\s\S]|[^'\\\r\n])*'?|`(?:\\[\s\S]|[^`\\])*`?|[\w$]+|[^\s]/g;
	let previous = "";
	let call = false;
	let argument: string | undefined;
	for (const [token] of text.matchAll(tokens)) {
		if (token.startsWith("//") || token.startsWith("/*")) continue;
		if (argument && (token === ")" || token === ",")) yield argument;
		argument = undefined;
		if ((token[0] === '"' || token[0] === "'") && token.at(-1) === token[0]) {
			const request = token.slice(1, -1);
			if (/^\.\.?\//.test(request)) {
				if (call) argument = request;
				else if (previous === "import" || previous === "from") yield request;
			}
		}
		call = token === "(" && (previous === "import" || previous === "require");
		previous = previous === "." ? "" : token;
	}
}

function resolveImport(files: Map<string, ProjectFile>, path: string): ProjectFile | undefined {
	const exact = files.get(path);
	if (exact) return exact;
	// TypeScript projects often spell the emitted JS extension in source.
	if (/\.[cm]?jsx?$/.test(path)) {
		const ts = path.replace(/j(sx?)$/, "t$1");
		return files.get(ts) ?? (ts.endsWith(".ts") ? files.get(`${ts}x`) : undefined);
	}
	for (const base of [path, posix.join(path, "index")]) {
		for (const extension of extensions) {
			const target = files.get(base + extension);
			if (target) return target;
		}
	}
}
