// Session opt-in and independent, retained Git checkouts for parallel workers.
import { execFile } from "node:child_process";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface WorkspaceSwitch {
	(): boolean;
	/** Keep isolation mandatory through the approved batch, independent of /workspaces off. */
	requireIsolation(): () => void;
	remember(paths: readonly string[], ctx: Pick<ExtensionContext, "ui">): void;
}

const switches = new WeakMap<ExtensionAPI, WorkspaceSwitch>();

/** Commands and invoke_harness share one isolation switch per extension instance. */
export function registerWorkspaces(pi: ExtensionAPI): WorkspaceSwitch {
	const existing = switches.get(pi);
	if (existing) return existing;
	let enabled = false;
	let required: symbol | undefined;
	const retained: string[] = [];
	pi.on("session_start", () => {
		enabled = false;
		required = undefined;
		retained.length = 0;
	});
	pi.registerCommand("workspaces", {
		description: "Parallel Git workspaces for this session: on | off | list",
		async handler(args, ctx) {
			const action = args.trim();
			if (action === "on" || action === "off") enabled = action === "on";
			else if (action && action !== "list") {
				ctx.ui.notify("Usage: /workspaces on|off|list", "warning");
				return;
			}
			const status = `Parallel workspaces: ${enabled ? "on" : "off"} (this session).${required ? " Mandatory for active alternatives." : ""}`;
			ctx.ui.notify(`${status}\n${retained.length ? retained.join("\n") : "No workspaces yet."}`, "info");
		},
	});
	const workspace = Object.assign(() => enabled || required !== undefined, {
		requireIsolation() {
			const token = Symbol();
			required = token;
			return () => {
				if (required === token) required = undefined;
			};
		},
		remember(paths: readonly string[], ctx: Pick<ExtensionContext, "ui">) {
			retained.push(...paths);
			ctx.ui.notify(`Retained workspaces (manual merge and cleanup):\n${paths.join("\n")}`, "info");
		},
	});
	switches.set(pi, workspace);
	return workspace;
}

/** Pin one clean HEAD. Never fall back to running workers in the source checkout. */
export async function isolateParallel(cwd: string, count: number): Promise<string[]> {
	if (!Number.isSafeInteger(count) || count < 1) throw new Error("Expected a positive integer workspace count.");
	const root = (await git(cwd, "rev-parse", "--show-toplevel")).replace(/\r?\n$/, "");
	const head = (await git(root, "rev-parse", "--verify", "HEAD^{commit}")).trim();
	if (await git(root, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none")) {
		throw new Error(
			"Parallel workspaces require a clean checkout. Commit or stash changes, including untracked files.",
		);
	}
	const temp = await realpath(tmpdir());
	const rel = relative(await realpath(root), temp);
	if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) {
		throw new Error("Parallel workspaces require a temporary directory outside the repository.");
	}

	const paths: string[] = [];
	try {
		for (let i = 0; i < count; i++) {
			const path = await mkdtemp(join(temp, "lyra-worker-"));
			paths.push(path);
			// Fetch by object ID into an empty repo: no local clone hardlinks, remotes, templates or history.
			await git(path, "init", "--template=", `--object-format=${head.length === 64 ? "sha256" : "sha1"}`);
			await git(path, "config", "core.hooksPath", "/dev/null");
			await git(
				path,
				"fetch",
				"--depth=1",
				"--no-tags",
				"--no-recurse-submodules",
				"--no-write-fetch-head",
				pathToFileURL(root).href,
				head,
			);
			await git(path, "checkout", "--detach", "--no-recurse-submodules", head);
		}
	} catch {
		throw new Error(
			`Workspace creation failed. Retained directories may be incomplete:\n${paths.join("\n") || "None"}`,
		);
	}
	return paths;
}

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
	try {
		const { stdout } = await run("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
			cwd,
			timeout: 120_000,
			env: {
				PATH: process.env.PATH,
				SystemRoot: process.env.SystemRoot,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_ALLOW_PROTOCOL: "file",
				GIT_NO_LAZY_FETCH: "1",
				GIT_NO_REPLACE_OBJECTS: "1",
				GIT_OPTIONAL_LOCKS: "0",
			},
		});
		return stdout;
	} catch {
		// Git diagnostics can include private filenames, remote URLs and credentials.
		throw new Error(
			"Cannot prepare parallel workspaces. Check Git and use a readable checkout with a committed HEAD.",
		);
	}
}
