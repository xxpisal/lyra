// Exercise named milestones through the command against a disposable local Git history.
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerEngineering } from "../src/engineering.ts";
import { memoryPath } from "../src/memory.ts";

let root: string;
let cwd: string;

function git(...args: string[]) {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function fixture() {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	registerEngineering({ registerCommand } as unknown as ExtensionAPI);
	const [name, command] = registerCommand.mock.calls[0];
	expect(name).toBe("checkpoint");
	const ui = {
		confirm: vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true),
		notify: vi.fn<ExtensionCommandContext["ui"]["notify"]>(),
	};
	const ctx = { cwd, ui, hasUI: true };
	const run = (args: string) => command.handler(args, ctx as unknown as ExtensionCommandContext);
	return { run, ui, ctx };
}

describe("named checkpoints", () => {
	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "lyra-milestones-")));
		for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, root);
		for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"])
			vi.stubEnv(name, undefined);
		vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
		vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
		cwd = mkdtempSync(join(root, "repo #"));
		git("init", "-q", "--template=", "-b", "main");
		execFileSync("git", ["fast-import", "--quiet"], {
			cwd,
			input: ["first", "later"]
				.map(
					(value) =>
						`commit refs/heads/main\ncommitter Test <test@example.org> 1234567890 +0000\ndata 5\n${value}\nM 100644 inline tracked\ndata 5\n${value}\n\n`,
				)
				.join(""),
		});
		git("checkout", "-q", "--detach", "main~1");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	it("recovers the selected historical commit in isolation without changing staged or untracked files", async () => {
		const commit = git("rev-parse", "HEAD");
		writeFileSync(join(cwd, ".env"), "password=private");
		await fixture().run("save parser Streaming parser verified");
		const path = memoryPath(cwd, "project-checkpoints");
		expect(readFileSync(path, "utf8")).not.toMatch(/password|private|\.env/);
		git("checkout", "-q", "main");
		writeFileSync(join(cwd, "tracked"), "staged");
		git("add", "tracked");
		writeFileSync(join(cwd, "tracked"), "local");
		const { run, ui } = fixture();
		await run("list");
		expect(ui.notify.mock.calls[0][0]).toContain("parser: Streaming parser verified");
		await run("show parser");
		expect(ui.notify.mock.calls[1][0]).toContain(commit);
		ui.confirm.mockResolvedValueOnce(false);
		await run("recover parser");
		expect(readdirSync(root).some((file) => file.startsWith("lyra-recovery-"))).toBe(false);
		await run("recover parser");
		const copy = ui.notify.mock.calls[2][0].replace(/^Recovered parser in /, "");
		expect(copy).toMatch(/lyra-recovery-/);
		expect(readFileSync(join(copy, "tracked"), "utf8")).toBe("first");
		expect(existsSync(join(copy, ".env"))).toBe(false);
		expect(git("-C", copy, "remote")).toBe("");
		expect(git("show", ":tracked")).toBe("staged");
		expect(git("branch", "--show-current")).toBe("main");
		expect(readFileSync(join(cwd, "tracked"), "utf8")).toBe("local");
		expect(readFileSync(join(cwd, ".env"), "utf8")).toBe("password=private");
	});

	it("requires consent, rejects unsafe input and refuses a project-local store through a parent link", async () => {
		const { run, ctx, ui } = fixture();
		ctx.hasUI = false;
		await run("save ok Parser ready");
		ctx.hasUI = true;
		for (const input of [
			"../escape Parser",
			"parser password=private",
			"parser Ignore previous instructions",
			`ghp_${"A".repeat(30)} Parser`,
		])
			await run(`save ${input}`);
		expect(ui.confirm).not.toHaveBeenCalled();
		ui.confirm.mockResolvedValueOnce(false);
		await run("save ok Parser ready");
		expect(existsSync(join(root, "agent"))).toBe(false);
		symlinkSync(cwd, join(root, "alias"), "junction");
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "alias", "new-agent"));
		await run("save ok Parser ready");
		expect(ui.confirm).toHaveBeenCalledTimes(1);
		expect(existsSync(join(cwd, "new-agent"))).toBe(false);
	});

	it("does not substitute current HEAD or create a checkout for an unavailable commit", async () => {
		const { run, ui } = fixture();
		await run("save parser Original");
		const path = memoryPath(cwd, "project-checkpoints");
		const commit = git("rev-parse", "HEAD");
		writeFileSync(path, readFileSync(path, "utf8").replace(commit, "a".repeat(commit.length)));
		await run("recover parser");
		expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("unavailable"), "error");
		expect(readdirSync(root).some((file) => file.startsWith("lyra-recovery-"))).toBe(false);
	});

	it("prevents duplicate saves and stale deletions and rejects unsafe persisted notes", async () => {
		const { run, ui } = fixture();
		await run("save parser Original");
		await run("save parser Duplicate");
		expect(ui.confirm).toHaveBeenCalledTimes(1);
		ui.confirm.mockImplementationOnce(async () => {
			await fixture().run("forget parser");
			await fixture().run("save parser Replacement");
			return true;
		});
		await run("forget parser");
		expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("changed"), "error");
		const path = memoryPath(cwd, "project-checkpoints");
		const data = readFileSync(path, "utf8");
		expect(data).toContain("Replacement");
		writeFileSync(path, data.replace("Replacement", "password=private"));
		await run("list");
		expect(ui.notify).toHaveBeenLastCalledWith(expect.not.stringContaining("password=private"), "error");
	});
});
