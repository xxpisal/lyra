import type { ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	applyNightshiftOsSandboxCliArg,
	buildDarwinSeatbeltProfile,
	buildLinuxBwrapArgs,
	createOsNightshiftSandbox,
	NIGHTSHIFT_OS_SANDBOX_ENV,
	NIGHTSHIFT_OS_SANDBOX_FLAG,
	type OsSandboxExecRequest,
	resolveEnvOsNightshiftSandbox,
} from "../src/flow/os-sandbox.ts";
import { evaluatePermissionGate } from "../src/guardrails.ts";
import { BUILTIN_CODING_TOOLS } from "../src/schema.ts";

describe("OS-native NightshiftSandbox", () => {
	it("builds strict macOS Seatbelt profile and rejects unsafe paths", () => {
		const profile = buildDarwinSeatbeltProfile("/tmp/ws", "/tmp/scratch");
		expect(profile).toContain("(deny default)");
		expect(profile).toContain("(deny network*)");
		expect(profile).toContain('(subpath "/tmp/ws")');
		expect(profile).toContain('(subpath "/tmp/scratch")');

		expect(() => buildDarwinSeatbeltProfile("relative/ws", "/tmp/scratch")).toThrow(/Unsafe workspace/);
		expect(() => buildDarwinSeatbeltProfile('/tmp/ws"bad', "/tmp/scratch")).toThrow(/Unsafe workspace/);
	});

	it("builds strict Linux bwrap arguments with unshared network and read-only root", () => {
		const args = buildLinuxBwrapArgs("/tmp/ws", "/tmp/scratch", "npm test");
		expect(args).toContain("--unshare-net");
		expect(args).toContain("--ro-bind");
		expect(args).toContain("--bind");
		expect(args.slice(-3)).toEqual(["sh", "-lc", "npm test"]);
	});

	it("parses CLI flag and env var cleanly", () => {
		const parsed = applyNightshiftOsSandboxCliArg(["--model", "foo", NIGHTSHIFT_OS_SANDBOX_FLAG, "task"]);
		expect(parsed).toEqual({ args: ["--model", "foo", "task"], enabled: true });

		expect(resolveEnvOsNightshiftSandbox({})).toBeUndefined();
		expect(resolveEnvOsNightshiftSandbox({ [NIGHTSHIFT_OS_SANDBOX_ENV]: "1" })).toBeDefined();
	});

	it("fails closed on unsupported platforms, unverified workspaces, and probe failures", async () => {
		const ctx = {} as ExtensionContext;

		const winSandbox = createOsNightshiftSandbox({ platform: "win32" });
		const winCheck = await winSandbox.check("/tmp/ws", ctx);
		expect(winCheck.ok).toBe(false);

		const darwinSandbox = createOsNightshiftSandbox({
			platform: "darwin",
			scratchDir: "/tmp/lyra-scratch-test",
			checkWorkspaceDir: async (p) => p,
			execProcess: async () => ({
				code: 1,
				stdout: "",
				stderr: "sandbox-exec denied",
				truncated: false,
				aborted: false,
			}),
		});
		const failCheck = await darwinSandbox.check("/tmp/ws", ctx);
		expect(failCheck.ok).toBe(false);

		// Unverified workspace refuses runCommand and createTools
		const runRes = await darwinSandbox.runCommand("echo hi", "/tmp/ws");
		expect(runRes.code).toBe(1);
		expect(runRes.output).toContain("not verified");
		expect(() => darwinSandbox.createTools?.("/tmp/ws")).toThrow(/not verified/);
	});

	it("verifies workspace, executes commands inside OS sandbox, and guards all coding tools", async () => {
		const calls: OsSandboxExecRequest[] = [];
		const execProcess = vi.fn(async (req: OsSandboxExecRequest) => {
			calls.push(req);
			return { code: 0, stdout: "ok", stderr: "", truncated: false, aborted: false };
		});

		const sandbox = createOsNightshiftSandbox({
			platform: "darwin",
			scratchDir: "/tmp/lyra-scratch-test",
			checkWorkspaceDir: async () => "/tmp/lyra-ws-canonical",
			execProcess,
		});

		const check = await sandbox.check("/tmp/lyra-ws-canonical", {} as ExtensionContext);
		expect(check).toEqual({ ok: true, label: "macos-seatbelt" });
		expect(calls[0].binary).toBe("/usr/bin/sandbox-exec");

		const run = await sandbox.runCommand("npm run check", "/tmp/lyra-ws-canonical");
		expect(run).toEqual({ code: 0, output: "ok" });
		expect(calls[1].env.TMPDIR).toBe("/tmp/lyra-scratch-test");

		const tools = sandbox.createTools?.("/tmp/lyra-ws-canonical") ?? [];
		expect(tools.map((t) => t.name).sort()).toEqual([...BUILTIN_CODING_TOOLS].sort());

		// Path guard blocks escaping workspace + scratch dir
		const writeTool = tools.find((t) => t.name === "write");
		expect.assert(writeTool);
		const blocked = await writeTool.execute(
			"id-1",
			{ path: "/etc/passwd", content: "bad" },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		expect((blocked.content[0] as { text: string }).text).toContain(
			"OS sandbox blocked write outside isolated workspace",
		);
	});
});

describe("scoped worker scratch dir in permission gate", () => {
	it("allows writes inside an explicit scratch dir while still blocking other host /tmp paths and protected files", () => {
		const cwd = "/tmp/lyra-workspace";
		const scratch = "/tmp/lyra-scratch-run1";
		const gate = { kind: "block_destructive" as const };

		expect(evaluatePermissionGate(gate, "write", { path: `${scratch}/helper.py` }, cwd, [scratch])).toBeUndefined();
		expect(evaluatePermissionGate(gate, "write", { path: "/tmp/other-dir/helper.py" }, cwd, [scratch])).toContain(
			"workspace boundary",
		);
		expect(evaluatePermissionGate(gate, "write", { path: `${scratch}/.env` }, cwd, [scratch])).toContain(
			"protected path",
		);
	});
});
