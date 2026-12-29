// Exercise the registered command against real working files and a separate staged version.
import { execFileSync } from "node:child_process";
import fs, {
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangeReview } from "../src/change-review.ts";

vi.mock("node:fs", async (original) => {
	const actual = await original<typeof fs>();
	return {
		...actual,
		default: actual,
		linkSync: vi.fn(actual.linkSync),
		renameSync: vi.fn(actual.renameSync),
		writeFileSync: vi.fn(actual.writeFileSync),
	};
});

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "review-")));
	dirs.push(base);
	const cwd = join(base, "repo");
	mkdirSync(cwd);
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
	git("init", "-q");
	const file = (name: string) => join(cwd, name);
	const read = (name: string) => readFileSync(file(name), "utf8");
	const artifacts = () => {
		const names = readdirSync(cwd).filter((name) => name.startsWith(".review-"));
		expect(names).toHaveLength(1);
		return names[0];
	};
	const put = (name: string, value: string) => writeFileSync(file(name), value);
	let handler: RegisteredCommand["handler"] | undefined;
	const onDiscard = vi.fn();
	const review = new ChangeReview(
		{
			registerCommand(name, command) {
				expect(name).toBe("changes");
				handler = command.handler;
			},
		} as ExtensionAPI,
		onDiscard,
	);
	const select = vi.fn<ExtensionCommandContext["ui"]["select"]>();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);
	const notify = vi.fn();
	const invoke = async (...answers: string[]) => {
		for (const answer of answers) select.mockResolvedValueOnce(answer);
		if (!handler) throw new Error("Missing command");
		await handler("", { cwd, hasUI: true, ui: { select, confirm, notify } } as unknown as ExtensionCommandContext);
	};
	let seq = 0;
	const start = (tool: string, args: unknown) => {
		const call = { id: String(++seq), harnessId: "worker", tool };
		review.track({ ...call, kind: "start", args });
		return (isError = false) => review.track({ ...call, kind: "end", isError, result: null });
	};
	const write = (path: string, content: string) => {
		const finish = start("write", { path, content });
		put(path, content);
		finish();
	};
	review.begin(cwd);
	return { onDiscard, cwd, file, git, read, put, review, select, confirm, notify, invoke, start, write, artifacts };
}

describe("ChangeReview", () => {
	it("shows the combined diff and restores only the selected dirty file, not its index entry", async () => {
		const { onDiscard, file, git, put, write, read, start, review, select, invoke } = setup();
		put("a", "staged");
		git("add", "a");
		const index = readFileSync(file(".git/index"));
		put("a", "my changes\r\n");
		put("b", "other");
		write("a", "one two\n");
		const finish = start("edit", {
			path: "./a",
			edits: [
				{ oldText: "one", newText: "first" },
				{ oldText: "two", newText: "second" },
			],
		});
		put("a", "first second\n");
		finish();
		write("b", "also changed");
		review.end();
		await invoke("a", "Discard");
		expect(select.mock.calls[1][0]).toContain("-my changes\\r\n+first second");
		expect(read("a")).toBe("my changes\r\n");
		expect(read("b")).toBe("also changed");
		expect(onDiscard).toHaveBeenCalledTimes(1);
		expect(readFileSync(file(".git/index"))).toEqual(index);
		await invoke();
		expect(select.mock.lastCall?.[1]).toEqual(["b", "Accept all"]);
	});

	it("requires confirmation, keeps individual files and accepts the rest without deleting new files", async () => {
		const { put, write, review, confirm, select, read, invoke } = setup();
		put("a", "before");
		write("a", "after");
		write("new", "created");
		review.end();
		confirm.mockResolvedValueOnce(false);
		await invoke("a", "Discard");
		expect(read("a")).toBe("after");
		await invoke("new", "Keep");
		expect(select.mock.lastCall?.[1]).toEqual(["Keep"]);
		await invoke("Accept all");
		expect(select.mock.lastCall?.[1]).toEqual(["a", "Accept all"]);
		expect(confirm).toHaveBeenCalledTimes(3);
		await invoke();
		expect(select).toHaveBeenCalledTimes(5);
		expect(read("new")).toBe("created");
		expect(read("a")).toBe("after");
	});

	it("refuses mismatched, failed, interrupted, overlapping and interleaved changes", async () => {
		const { put, write, start, review, invoke, select } = setup();
		const finish = start("write", { path: "wrong", content: "agent" });
		put("wrong", "someone else");
		finish();
		put("edit", "old text");
		const edited = start("edit", { path: "edit", oldText: "old", newText: "new" });
		put("edit", "new text plus unrelated edit");
		edited();
		const failed = start("write", { path: "failed", content: "partial" });
		put("failed", "partial");
		failed(true);
		const overlap = start("write", { path: "both", content: "same" });
		write("both", "same");
		overlap();
		write("busy", "agent");
		put("busy", "user");
		write("busy", "agent again");
		write("unfinished", "first");
		start("write", { path: "unfinished", content: "next" });
		review.end();
		await invoke();
		expect(select).not.toHaveBeenCalled();
	});

	it("ignores raw commands, unsafe paths, links, nested repositories and unsafe text", async () => {
		const { cwd, file, put, write, review, start, invoke, select, notify } = setup();
		start("bash", { command: "private-command", path: "shell", content: "output" })();
		put("target", "original");
		symlinkSync(file("target"), file("link"));
		linkSync(file("target"), file("hard"));
		mkdirSync(file("dir"));
		symlinkSync(file("dir"), file("alias"));
		execFileSync("git", ["init", "-q", "nested"], { cwd });
		for (const path of ["link", "hard", "alias/a", "nested/a", "../outside", ".git/test", ".env.local", "auth.json"])
			write(path, "private-value");
		put("binary", "a\0b");
		write("binary", "safe");
		write("large", "x".repeat(33000));
		write("control", "\x1b[31m");
		write("config", "password=hunter2");
		review.end();
		await invoke();
		expect(select).not.toHaveBeenCalled();
		expect(notify.mock.calls.flat().join(" ")).not.toMatch(/private|hunter2/);
	});

	it.each(["Discard", "Accept all"])("rechecks after confirming %s", async (action) => {
		const { put, write, read, review, confirm, invoke, notify } = setup();
		put("a", "before");
		write("a", "after");
		review.end();
		confirm.mockImplementationOnce(async () => {
			put("a", "new user work");
			return true;
		});
		await invoke(...(action === "Discard" ? ["a", action] : [action]));
		expect(read("a")).toBe("new user work");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("stale"), "warning");
	});

	it("preflights hard links privately before capture and allows retry when links are unsupported", async () => {
		const { file, put, write, review, invoke, read, notify, onDiscard, artifacts } = setup();
		put("a", "before");
		write("a", "after");
		review.end();
		const original = lstatSync(file("a"), { bigint: true });
		const capture = vi.mocked(renameSync).mock.calls.length;
		vi.mocked(linkSync).mockImplementationOnce(() => {
			throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" });
		});
		await invoke("a", "Discard");
		const dir = artifacts();
		expect(vi.mocked(linkSync).mock.lastCall).toEqual([file(join(dir, "probe")), file(join(dir, "probe-link"))]);
		expect(renameSync).toHaveBeenCalledTimes(capture);
		expect(onDiscard).not.toHaveBeenCalled();
		expect(read("a")).toBe("after");
		expect(lstatSync(file("a"), { bigint: true })).toMatchObject({ ino: original.ino, ctimeNs: original.ctimeNs });
		expect(readdirSync(file(dir))).toEqual(["probe"]);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Hard-link preflight failed"), "warning");
		await invoke("a", "Discard");
		expect(read("a")).toBe("before");
		expect(onDiscard).toHaveBeenCalledOnce();
	});

	it("restores a single-linked executable that can be reviewed again with the backup still present", async () => {
		const { cwd, file, put, write, review, invoke, read, artifacts } = setup();
		put("a", "before");
		fs.chmodSync(file("a"), 0o750);
		write("a", "after");
		review.end();
		await invoke("a", "Discard");
		const dir = artifacts();
		expect(read("a")).toBe("before");
		expect(lstatSync(file("a")).nlink).toBe(1);
		if (process.platform !== "win32") expect(lstatSync(file("a")).mode & 0o777).toBe(0o750);
		expect(readdirSync(file(dir)).sort()).toEqual(["backup", "probe", "probe-link"]);
		review.begin(cwd);
		write("a", "another edit");
		review.end();
		await invoke("a", "Discard");
		expect(read("a")).toBe("before");
		expect(read(join(dir, "backup"))).toBe("after");
	});

	it.each(["before capture", "after capture"])("preserves concurrent writes %s", async (when) => {
		const { file, put, write, review, invoke, read, notify, onDiscard, artifacts } = setup();
		put("a", "before");
		write("a", "after");
		review.end();
		vi.mocked(renameSync).mockImplementationOnce((from, to) => {
			if (when === "before capture") put("a", "concurrent");
			fs.renameSync(from, to);
			if (when === "after capture") put("a", "concurrent");
		});
		await invoke("a", "Discard");
		expect(read("a")).toBe("concurrent");
		expect(onDiscard).toHaveBeenCalledOnce();
		const backup = join(artifacts(), "backup");
		expect(read(backup)).toBe(when === "before capture" ? "concurrent" : "after");
		expect(lstatSync(file("a")).nlink).toBe(when === "before capture" ? 2 : 1);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(backup), "warning");
	});

	it("preserves checkpoints and leaves the probes untouched when capture fails", async () => {
		const { file, put, write, review, invoke, read, onDiscard, notify, artifacts } = setup();
		put("a", "before");
		write("a", "after");
		review.end();
		vi.mocked(renameSync).mockImplementationOnce(() => {
			throw new Error("capture failed");
		});
		await invoke("a", "Discard");
		expect(onDiscard).not.toHaveBeenCalled();
		expect(read("a")).toBe("after");
		const dir = artifacts();
		expect(readdirSync(file(dir)).sort()).toEqual(["probe", "probe-link"]);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(dir), "warning");
	});

	it.each(["a", "backup"])("refuses to capture over a change to %s during preflight", async (target) => {
		const { put, write, review, invoke, read, onDiscard, artifacts } = setup();
		put("a", "before");
		write("a", "after");
		review.end();
		vi.mocked(linkSync).mockImplementationOnce((from, to) => {
			fs.linkSync(from, to);
			put(target === "a" ? target : join(artifacts(), target), "concurrent");
		});
		await invoke("a", "Discard");
		expect(read("a")).toBe(target === "a" ? "concurrent" : "after");
		if (target === "backup") expect(read(join(artifacts(), target))).toBe("concurrent");
		expect(onDiscard).not.toHaveBeenCalled();
	});

	it("never publishes or removes a replaced probe", async () => {
		const { file, put, write, review, invoke, read, onDiscard, artifacts } = setup();
		put("a", "before");
		write("a", "after");
		review.end();
		onDiscard.mockImplementationOnce(() => {
			put("replacement", "concurrent");
			fs.renameSync(file("replacement"), file(join(artifacts(), "probe")));
		});
		await invoke("a", "Discard");
		expect(read("a")).toBe("before");
		expect(read(join(artifacts(), "probe"))).toBe("concurrent");
		expect(read(join(artifacts(), "probe-link"))).toBe("");
	});

	it("preserves a replacement between exclusive creation and the descriptor write", async () => {
		const { file, put, write, review, invoke, read, onDiscard, artifacts, notify } = setup();
		put("a", "before");
		write("a", "after");
		review.end();
		onDiscard.mockImplementationOnce(() => {
			vi.mocked(writeFileSync).mockImplementationOnce((fd, data) => {
				fs.renameSync(file("a"), file("moved"));
				put("a", "concurrent");
				fs.writeFileSync(fd, data);
			});
		});
		await invoke("a", "Discard");
		expect(read("a")).toBe("concurrent");
		expect(read("moved")).toBe("before");
		expect(read(join(artifacts(), "backup"))).toBe("after");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Restore conflict"), "warning");
	});

	it("does not remove a partial publication to make room for rollback", async () => {
		const { file, put, write, review, invoke, read, onDiscard, artifacts, notify } = setup();
		put("a", "before");
		write("a", "after");
		review.end();
		onDiscard.mockImplementationOnce(() => {
			vi.mocked(writeFileSync).mockImplementationOnce((fd) => {
				fs.writeFileSync(fd, "part");
				throw new Error("out of space");
			});
		});
		await invoke("a", "Discard");
		fs.chmodSync(file("a"), 0o600);
		expect(read("a")).toBe("part");
		const backup = join(artifacts(), "backup");
		expect(read(backup)).toBe("after");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(backup), "warning");
	});

	it("rejects a changed HEAD during confirmation and on subsequent review", async () => {
		const { git, put, write, review, invoke, read, confirm, select, notify, onDiscard } = setup();
		put("a", "before");
		write("a", "after");
		review.end();
		confirm.mockImplementationOnce(async () => {
			git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "advance");
			return true;
		});
		await invoke("a", "Discard");
		expect(read("a")).toBe("after");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("stale"), "warning");
		expect(onDiscard).not.toHaveBeenCalled();
		await invoke();
		expect(select).toHaveBeenCalledTimes(2);
	});

	it("rejects a parent replaced with a symlink during confirmation", async () => {
		const { file, put, write, read, review, confirm, invoke } = setup();
		mkdirSync(file("dir"));
		put("dir/a", "before");
		write("dir/a", "after");
		review.end();
		confirm.mockImplementationOnce(async () => {
			renameSync(file("dir"), file("moved"));
			symlinkSync(file("moved"), file("dir"));
			return true;
		});
		await invoke("dir/a", "Discard");
		expect(read("moved/a")).toBe("after");
	});
});
