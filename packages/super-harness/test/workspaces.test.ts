// Exercise session state and isolation against real local Git repositories.
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isolateParallel, registerWorkspaces } from "../src/workspaces.ts";

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("isolateParallel", () => {
	let temp: string;
	let source: string;
	beforeEach(() => {
		temp = realpathSync(mkdtempSync(join(tmpdir(), "workspace-test-")));
		for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temp);
		vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
		vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
		source = mkdtempSync(join(temp, "source $() ; #"));
		git(source, "init", "-q", "--template=");
		writeFileSync(join(source, "tracked"), "original");
		writeFileSync(join(source, ".gitignore"), ".env\n");
		git(source, "add", ".");
		git(source, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "initial");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(temp, { recursive: true, force: true });
	});

	it("pins independent private copies without ignored secrets, hooks, global config or remotes", async () => {
		const head = git(source, "rev-parse", "HEAD");
		writeFileSync(join(source, ".env"), "ignored secret");
		git(source, "remote", "add", "origin", "https://secret@example.org/private");
		git(source, "config", "core.hooksPath", join(source, ".git"));
		writeFileSync(join(source, ".git", "post-checkout"), "#!/bin/sh\ntouch hook-ran\n", { mode: 0o755 });
		writeFileSync(join(source, "tracked"), "later");
		git(source, "add", "tracked");
		git(source, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "later");
		git(source, "-c", "core.hooksPath=/dev/null", "checkout", "--detach", "-q", head);
		vi.stubEnv("GIT_CONFIG_GLOBAL", join(source, ".git/config"));
		vi.stubEnv("GIT_DIR", join(temp, "missing"));
		const copies = await isolateParallel(source, 2);
		vi.stubEnv("GIT_DIR", undefined);
		vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
		expect(new Set(copies).size).toBe(2);
		for (const copy of copies) {
			expect(dirname(copy)).toBe(temp);
			if (process.platform !== "win32") expect(statSync(copy).mode & 0o077).toBe(0);
			expect(git(copy, "rev-parse", "HEAD")).toBe(head);
			expect(git(copy, "remote")).toBe("");
			expect(git(copy, "status", "--porcelain")).toBe("");
			for (const file of [".env", ".git/hooks", ".git/objects/info/alternates", ".git/FETCH_HEAD"]) {
				expect(existsSync(join(copy, file))).toBe(false);
			}
		}
		writeFileSync(join(copies[0], "tracked"), "changed");
		git(copies[0], "add", "tracked");
		for (const other of [source, copies[1]]) {
			expect(readFileSync(join(other, "tracked"), "utf8")).toBe("original");
			expect(git(other, "status", "--porcelain")).toBe("");
		}
	});

	it("does not initialize or fetch submodules", async () => {
		const head = git(source, "rev-parse", "HEAD");
		writeFileSync(join(source, ".gitmodules"), '[submodule "child"]\npath = child\nurl = ./missing\n');
		git(source, "add", ".gitmodules");
		git(source, "update-index", "--add", "--cacheinfo", `160000,${head},child`);
		git(source, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "gitlink");
		mkdirSync(join(source, "child"));
		const [copy] = await isolateParallel(source, 1);
		expect(git(copy, "submodule", "status")).toBe(`-${head} child`);
		expect(existsSync(join(copy, ".git/modules"))).toBe(false);
	});

	it.each(["staged", "unstaged", "untracked"])("rejects %s changes without listing filenames", async (kind) => {
		git(source, "config", "status.showUntrackedFiles", "no");
		writeFileSync(join(source, kind === "untracked" ? "secret" : "tracked"), "changed");
		if (kind === "staged") git(source, "add", "tracked");
		await expect(isolateParallel(source, 2)).rejects.toThrow(/clean checkout/);
	});

	it("fails closed for invalid counts, missing commits and unsafe temp roots", async () => {
		await expect(isolateParallel(source, 1.5)).rejects.toThrow(/positive integer/);
		await expect(isolateParallel(temp, 1)).rejects.toThrow(/committed HEAD/);
		for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, source);
		await expect(isolateParallel(source, 1)).rejects.toThrow(/outside/);
	});
});

it("opts in per session and shows retained paths immediately and after switching off", async () => {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const on = vi.fn();
	const enabled = registerWorkspaces({ registerCommand, on } as unknown as ExtensionAPI);
	const [name, command] = registerCommand.mock.calls[0];
	expect(name).toBe("workspaces");
	const notify = vi.fn();
	const ctx = { ui: { notify } } as unknown as ExtensionCommandContext;
	expect(enabled()).toBe(false);
	await command.handler("on", ctx);
	expect(enabled()).toBe(true);
	enabled.remember(["/one", "/two"], ctx);
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("/one\n/two"), "info");
	await command.handler("off", ctx);
	expect(enabled()).toBe(false);
	await command.handler("list", ctx);
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("/one\n/two"), "info");
	await command.handler("on", ctx);
	expect(on.mock.calls[0][0]).toBe("session_start");
	on.mock.calls[0][1]();
	expect(enabled()).toBe(false);
	await command.handler("list", ctx);
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("No workspaces"), "info");
});
