// Named milestones point to committed code; recovery creates a separate private checkout.
import { execFile } from "node:child_process";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { arr, compile, obj, str } from "@earendil-works/pi-schema";
import { memoryPath, readPrivateStore, safeProjectNote, updatePrivateStore } from "./memory.ts";

const usage = "save <name> <milestone> | list | show <name> | recover <name> | forget <name>";
const limit = 32;
const validName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const checkpoint = obj({
	name: str({ pattern: validName.source }),
	note: str({ minLength: 1, maxLength: 240 }),
	commit: str({ pattern: hash.source }),
	savedAt: str({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" }),
});
const store = compile(obj({ checkpoints: arr(checkpoint, { maxItems: limit }) }));

/** Register private, project-scoped checkpoints without changing the source repository. */
export function registerEngineering(pi: ExtensionAPI): void {
	pi.registerCommand("checkpoint", {
		description: `Named Git milestones (committed HEAD only): ${usage}`,
		async handler(args, ctx) {
			if (!ctx.hasUI) return ctx.ui.notify("Checkpoints require an interactive session.", "warning");
			try {
				await manage(args, ctx);
			} catch {
				// Git diagnostics can contain credentials, private paths and repository-controlled text.
				ctx.ui.notify(
					"Checkpoint unavailable or changed. Check private storage and local Git commit availability.",
					"error",
				);
			}
		},
	});
}

async function manage(args: string, { cwd, ui }: ExtensionCommandContext): Promise<void> {
	const [verb, name, ...words] = args.trim().split(/ +/);
	const resolvePath = () => memoryPath(cwd, "project-checkpoints");
	const path = resolvePath();
	const entries = load(path);
	if ((!verb || verb === "list") && !name) {
		return ui.notify(entries.map(describe).join("\n") || "No named checkpoints.", "info");
	}
	if (!name || !validName.test(name) || !safeProjectNote(name) || (verb !== "save" && words.length)) {
		return ui.notify(`Usage: /checkpoint ${usage}. Use a short non-sensitive slug.`, "warning");
	}
	const entry = entries.find((item) => item.name === name);
	if (verb === "save") {
		const note = words.join(" ");
		if (!safeProjectNote(note))
			return ui.notify("Provide one non-sensitive milestone (1–240 characters), not instructions.", "warning");
		if (entry) return ui.notify("Checkpoint already exists. Choose another name.", "warning");
		if (entries.length >= limit) return ui.notify("Checkpoint storage full. Forget one first.", "warning");
		const commit = await git(cwd, "rev-parse", "--verify", "HEAD^{commit}");
		if (!hash.test(commit)) throw new Error("Invalid HEAD");
		const message = `${name}: ${note}\nSave a private pointer to ${commit}? Only committed code is recoverable. Staged, unstaged and untracked changes are excluded. Git must retain this commit.`;
		if (!(await ui.confirm("Save checkpoint", message))) return;
		updatePrivateStore(path, resolvePath, () => {
			const checkpoints = load(path);
			if (checkpoints.length >= limit || checkpoints.some((item) => item.name === name))
				throw new Error("Checkpoint changed");
			checkpoints.push({ name, note, commit, savedAt: new Date().toISOString() });
			return { checkpoints };
		});
		return ui.notify(`Saved ${name} at ${commit}. Recover with /checkpoint recover ${name}.`, "info");
	}
	if (!entry) return ui.notify("Unknown checkpoint. See /checkpoint list.", "warning");
	if (verb === "show") return ui.notify(describe(entry), "info");
	if (verb === "recover") {
		if (
			!(await ui.confirm(
				"Recover checkpoint",
				`${describe(entry)}\nCreate an independent Git checkout in a new temporary directory? The current workspace stays untouched. Cleanup is manual.`,
			))
		)
			return;
		return ui.notify(`Recovered ${name} in ${await recover(cwd, entry.commit)}`, "info");
	}
	if (verb === "forget") {
		if (!(await ui.confirm("Forget checkpoint", `Remove only this private pointer?\n${describe(entry)}`))) return;
		updatePrivateStore(path, resolvePath, () => {
			const checkpoints = load(path);
			const current = checkpoints.find((item) => item.name === name);
			if (
				!current ||
				current.commit !== entry.commit ||
				current.note !== entry.note ||
				current.savedAt !== entry.savedAt
			)
				throw new Error("Checkpoint changed");
			return { checkpoints: checkpoints.filter((item) => item !== current) };
		});
		return ui.notify(`Forgot ${name}.`, "info");
	}
	ui.notify(`Usage: /checkpoint ${usage}`, "warning");
}

function load(path: string) {
	const data = readPrivateStore(path);
	if (data === undefined) return [];
	if (!store.check(data)) throw new Error("Invalid checkpoint store");
	const seen = new Set<string>();
	for (const { name, note } of data.checkpoints) {
		if (seen.has(name) || !safeProjectNote(name) || !safeProjectNote(note)) throw new Error("Invalid checkpoint");
		seen.add(name);
	}
	return data.checkpoints;
}

function describe(entry: ReturnType<typeof load>[number]): string {
	return `${entry.name}: ${entry.note} · ${entry.savedAt} · ${entry.commit}`;
}

// Like isolateParallel, but fetch the selected historical commit even when the source tree is dirty.
async function recover(cwd: string, commit: string): Promise<string> {
	const root = await realpath(await git(cwd, "rev-parse", "--show-toplevel"));
	const temp = await realpath(tmpdir());
	const rel = relative(root, temp);
	if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) throw new Error("Project-local temp directory");
	if ((await git(root, "cat-file", "-t", commit)) !== "commit") throw new Error("Missing commit");
	const path = await mkdtemp(join(temp, "lyra-recovery-"));
	await git(path, "init", "--template=", `--object-format=${commit.length === 64 ? "sha256" : "sha1"}`);
	await git(
		path,
		"fetch",
		"--depth=1",
		"--no-tags",
		"--no-recurse-submodules",
		"--no-write-fetch-head",
		pathToFileURL(root).href,
		commit,
	);
	await git(path, "checkout", "--detach", "--no-recurse-submodules", commit);
	return path;
}

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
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
	return stdout.replace(/\r?\n$/, "");
}
