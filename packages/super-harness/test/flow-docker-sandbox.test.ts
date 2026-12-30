// Offline tests for opt-in Docker isolation in Lyra /nightshift, runner sandboxTools, and CLI/executor wiring.
import * as fs from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { runInNewContext } from "node:vm";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	SessionManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { ProviderHealthTracker } from "../src/failover.ts";
import {
	applyNightshiftDockerCliArg,
	buildDockerRunArgs,
	createDockerNightshiftSandbox,
	type DockerExecRequest,
	type DockerExecResponse,
	isValidDockerImageRef,
	NIGHTSHIFT_DOCKER_IMAGE_ENV,
	resolveEnvDockerNightshiftSandbox,
	toContainerPath,
} from "../src/flow/docker-sandbox.ts";
import { createExecutor, type NightshiftExecutorDeps } from "../src/flow/execute.ts";
import { type Flow, save, type Task } from "../src/flow/state.ts";
import { BROWSER_SUB_HARNESS, CODING_SUB_HARNESS, REVIEWER_SUB_HARNESS, VERIFY_SUB_HARNESS } from "../src/presets.ts";
import { shellInterrupted } from "../src/recovery.ts";
import { HarnessRegistry } from "../src/registry.ts";
import type { RequestRouting } from "../src/routing.ts";
import { createEmptyUsage, type RunSubHarnessOptions, runSubHarness, SubHarnessSessionPool } from "../src/runner.ts";
import { SpecialistSession } from "../src/specialists.ts";
import type { InvokeHarnessOutcome, InvokeHarnessRequest, SubHarnessSpec } from "../src/types.ts";

const PINNED_IMAGE_ID = `sha256:${"a".repeat(64)}`;
const INITIAL_GIT_SHA = "1".repeat(40);
const HOST_CWD = "/tmp/lyra-host-checkout";
const ISOLATED_CWD = "/tmp/lyra-isolated-checkout-1";

const DEFAULT_MODEL = {
	provider: "anthropic",
	id: "claude-sonnet-4-5",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200_000,
	maxTokens: 8192,
};

function makeExtensionContext(flow?: Flow, signal?: AbortSignal): ExtensionContext {
	const sessionManager = SessionManager.inMemory(HOST_CWD);
	const pi = {
		appendEntry(customType: string, data?: unknown) {
			sessionManager.appendCustomEntry(customType, data);
		},
	} as unknown as ExtensionAPI;
	if (flow) save(pi, flow);
	return {
		cwd: HOST_CWD,
		hasUI: true,
		signal,
		sessionManager,
		model: DEFAULT_MODEL,
		scopedModels: [],
		modelRegistry: { getAvailable: () => [DEFAULT_MODEL] },
		ui: { notify: vi.fn() },
	} as unknown as ExtensionContext;
}

function makeToolContext(cwd = ISOLATED_CWD): ExtensionToolContext {
	return {
		...makeExtensionContext(),
		cwd,
		tools: [],
		async executeTool() {
			throw new Error("Unexpected nested tool call");
		},
	};
}

function makeFakeDocker(handler?: (req: DockerExecRequest) => Promise<DockerExecResponse> | DockerExecResponse) {
	const calls: DockerExecRequest[] = [];
	const execDocker = vi.fn(async (req: DockerExecRequest): Promise<DockerExecResponse> => {
		calls.push(req);
		if (handler) return await handler(req);
		if (req.args[0] === "image" && req.args[1] === "inspect") {
			return { code: 0, stdout: `${PINNED_IMAGE_ID}\n`, stderr: "", truncated: false, aborted: false };
		}
		if (req.args[0] === "rm") {
			return { code: 0, stdout: "", stderr: "", truncated: false, aborted: false };
		}
		return { code: 0, stdout: "", stderr: "", truncated: false, aborted: false };
	});
	return { calls, execDocker };
}

describe("Docker nightshift CLI and env opt-in", () => {
	it("validates local Docker image references and rejects flags or shell metacharacters", () => {
		expect(isValidDockerImageRef("lyra-sandbox:local")).toBe(true);
		expect(isValidDockerImageRef("registry.local/team/dev-node:22.1")).toBe(true);
		expect(isValidDockerImageRef(PINNED_IMAGE_ID)).toBe(true);
		expect(isValidDockerImageRef(`lyra-sandbox@${PINNED_IMAGE_ID}`)).toBe(true);

		expect(isValidDockerImageRef("")).toBe(false);
		expect(isValidDockerImageRef("   ")).toBe(false);
		expect(isValidDockerImageRef("--privileged")).toBe(false);
		expect(isValidDockerImageRef("alpine; rm -rf /")).toBe(false);
		expect(isValidDockerImageRef("alpine$(id)")).toBe(false);
	});

	it("parses and strips --nightshift-docker-image from CLI args and fails closed on invalid values", () => {
		expect(applyNightshiftDockerCliArg(["--nightshift-docker-image", "lyra-dev:local", "--model", "foo"])).toEqual({
			args: ["--model", "foo"],
			image: "lyra-dev:local",
		});
		expect(applyNightshiftDockerCliArg([`--nightshift-docker-image=${PINNED_IMAGE_ID}`, "hello"])).toEqual({
			args: ["hello"],
			image: PINNED_IMAGE_ID,
		});
		expect(applyNightshiftDockerCliArg(["--model", "foo"])).toEqual({ args: ["--model", "foo"] });

		const missing = applyNightshiftDockerCliArg(["--nightshift-docker-image"]);
		expect(missing.error).toContain("--nightshift-docker-image");

		const flagNext = applyNightshiftDockerCliArg(["--nightshift-docker-image", "--model"]);
		expect(flagNext.error).toContain("--nightshift-docker-image");

		const invalid = applyNightshiftDockerCliArg(["--nightshift-docker-image=bad;img"]);
		expect(invalid.error).toContain("Invalid --nightshift-docker-image");
	});

	it("resolves env opt-in only when LYRA_NIGHTSHIFT_DOCKER_IMAGE is non-empty", () => {
		expect(resolveEnvDockerNightshiftSandbox({})).toBeUndefined();
		expect(resolveEnvDockerNightshiftSandbox({ [NIGHTSHIFT_DOCKER_IMAGE_ENV]: "   " })).toBeUndefined();
		expect(resolveEnvDockerNightshiftSandbox({ [NIGHTSHIFT_DOCKER_IMAGE_ENV]: "lyra-dev:local" })).toBeDefined();
	});
});

describe("Docker container hardening and path containment", () => {
	it("builds hardened docker run args with no network, no pull, resource caps, and isolated mount only", () => {
		const args = buildDockerRunArgs({
			containerName: "lyra-nightshift-test",
			image: PINNED_IMAGE_ID,
			workspacePath: ISOLATED_CWD,
			entrypoint: "sh",
			entrypointArgs: ["-c", "git status --porcelain"],
			cpus: "2",
			memory: "2g",
			pidsLimit: 256,
			user: "1000:1000",
		});

		expect(args).toContain("--rm");
		expect(args).toContain("--pull=never");
		expect(args).toContain("--network=none");
		expect(args).toContain("--read-only");
		expect(args).toContain("--cap-drop=ALL");
		expect(args).toContain("--security-opt=no-new-privileges");
		expect(args).toContain("--pids-limit=256");
		expect(args).toContain("--cpus=2");
		expect(args).toContain("--memory=2g");
		expect(args).toContain("--memory-swap=2g");
		expect(args).toContain("--log-driver=none");
		expect(args).toContain("--no-healthcheck");
		expect(args).toContain("--workdir=/workspace");
		expect(args).toContain("--user=1000:1000");

		const mountFlags = args.filter((arg) => arg === "--mount" || arg === "-v" || arg === "--volume");
		expect(mountFlags).toEqual(["--mount"]);
		const mountIdx = args.indexOf("--mount");
		expect(args[mountIdx + 1]).toBe(`type=bind,src=${ISOLATED_CWD},dst=/workspace,bind-recursive=disabled`);
		expect(args.slice(-4)).toEqual(["--entrypoint=sh", PINNED_IMAGE_ID, "-c", "git status --porcelain"]);
	});

	it("rejects ambiguous bind sources and flags in the image position", () => {
		const args = {
			containerName: "lyra-nightshift-test",
			image: PINNED_IMAGE_ID,
			workspacePath: ISOLATED_CWD,
			entrypoint: "sh",
			entrypointArgs: ["-c", "true"],
			cpus: "1",
			memory: "1g",
			pidsLimit: 64,
		};
		for (const workspacePath of [
			"/",
			"relative",
			"/tmp/../etc",
			"/tmp/bad,readonly=false",
			'/tmp/"alias"',
			"/tmp/bad\npath",
			"/tmp/alias ",
		]) {
			expect(() => buildDockerRunArgs({ ...args, workspacePath })).toThrow(/unsafe characters/i);
		}
		expect(() => buildDockerRunArgs({ ...args, image: "--volume=/:/host" })).toThrow(/pinned/i);
	});

	it("maps paths into /workspace and rejects escapes", () => {
		expect(toContainerPath("src/index.ts", ISOLATED_CWD)).toBe("/workspace/src/index.ts");
		expect(toContainerPath(`${ISOLATED_CWD}/src/a.ts`, ISOLATED_CWD)).toBe("/workspace/src/a.ts");
		expect(toContainerPath("/workspace/src/b.ts", ISOLATED_CWD)).toBe("/workspace/src/b.ts");
		expect(toContainerPath(".", ISOLATED_CWD)).toBe("/workspace");

		expect(() => toContainerPath("../secret.txt", ISOLATED_CWD)).toThrow(/escapes/i);
		expect(() => toContainerPath("/etc/passwd", ISOLATED_CWD)).toThrow(/escapes/i);
		expect(() => toContainerPath("/workspace/../etc/passwd", ISOLATED_CWD)).toThrow(/escapes/i);
		expect(() => toContainerPath("src/a\0b.ts", ISOLATED_CWD)).toThrow(/null byte/i);
	});
});

describe("createDockerNightshiftSandbox preflight, execution, caps, and cleanup", () => {
	it("fails closed when image is missing locally or daemon is unavailable (never pulls)", async () => {
		const { execDocker, calls } = makeFakeDocker(async () => ({
			code: 1,
			stdout: "",
			stderr: "Error: No such image: lyra-missing:local",
			truncated: false,
			aborted: false,
		}));
		const sandbox = createDockerNightshiftSandbox({
			image: "lyra-missing:local",
			execDocker,
			checkWorkspaceDir: async () => true,
		});

		const res = await sandbox.check(ISOLATED_CWD, makeExtensionContext());
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.reason).toContain("no pull allowed");
		expect(calls).toHaveLength(1);
		expect(calls[0].args).toEqual([
			"image",
			"inspect",
			"--format",
			expect.stringMatching(/Config\.Volumes.*lyra\.nightshift\.node_modules.*deps:.*\.Id/),
			"lyra-missing:local",
		]);
		// Ensure isolated DOCKER_CONFIG and no host API keys leaked into docker CLI env.
		expect(calls[0].env.DOCKER_CONFIG).toBeTruthy();
		expect(calls[0].env.OPENAI_API_KEY).toBeUndefined();
		expect(calls[0].env.ANTHROPIC_API_KEY).toBeUndefined();

		// Calling runCommand before successful check fails closed.
		const cmd = await sandbox.runCommand("git rev-parse --verify HEAD", ISOLATED_CWD);
		expect(cmd.code).toBe(1);
		expect(cmd.output).toContain("not verified");
	});

	it("binds each workspace to its own inspection and rejects unrelated or overlapping mounts", async () => {
		const other = `${ISOLATED_CWD}-other`;
		const { calls, execDocker } = makeFakeDocker();
		const sandbox = createDockerNightshiftSandbox({
			image: "local",
			execDocker,
			checkWorkspaceDir: async () => true,
		});
		const ctx = makeExtensionContext();
		for (const path of ["/", "/tmp", HOST_CWD, `${HOST_CWD}/child`, `${ISOLATED_CWD}/..`, "relative"]) {
			expect((await sandbox.check(path, ctx)).ok).toBe(false);
		}
		expect(calls).toHaveLength(0);
		const started = Promise.withResolvers<void>();
		const inspect = Promise.withResolvers<DockerExecResponse>();
		execDocker.mockImplementationOnce(async () => {
			started.resolve();
			return inspect.promise;
		});
		const first = sandbox.check(ISOLATED_CWD, ctx);
		await started.promise;
		const second = `sha256:${"b".repeat(64)}`;
		execDocker.mockResolvedValueOnce({ code: 0, stdout: second, stderr: "", truncated: false, aborted: false });
		expect((await sandbox.check(other, ctx)).ok).toBe(true);
		expect((await sandbox.runCommand("true", ISOLATED_CWD)).code).toBe(1);
		expect(() => sandbox.createTools(ISOLATED_CWD)).toThrow(/not verified/);
		inspect.resolve({ code: 0, stdout: PINNED_IMAGE_ID, stderr: "", truncated: false, aborted: false });
		expect((await first).ok).toBe(true);
		await Promise.all([sandbox.runCommand("a", ISOLATED_CWD), sandbox.runCommand("b", other)]);
		expect(calls.find((c) => c.args.at(-1) === "a")?.args).toContain(PINNED_IMAGE_ID);
		expect(calls.find((c) => c.args.at(-1) === "b")?.args).toContain(second);
		execDocker.mockResolvedValueOnce({ code: 0, stdout: "volumes", stderr: "", truncated: false, aborted: false });
		expect(await sandbox.check(other, ctx)).toMatchObject({ ok: false, reason: expect.stringContaining("volume") });
		expect((await sandbox.runCommand("true", other)).code).toBe(1);
		expect((await sandbox.runCommand("true", ISOLATED_CWD)).code).toBe(0);
	});

	it("never restores an older grant after a failed concurrent recheck or rebinds stale tools", async () => {
		const { execDocker, calls } = makeFakeDocker();
		const sandbox = createDockerNightshiftSandbox({
			image: "local",
			execDocker,
			checkWorkspaceDir: async () => true,
		});
		const ctx = makeExtensionContext();
		expect((await sandbox.check(ISOLATED_CWD, ctx)).ok).toBe(true);
		const stale = sandbox.createTools(ISOLATED_CWD).find((t) => t.name === "write")!;
		const started = Promise.withResolvers<void>();
		const inspect = Promise.withResolvers<DockerExecResponse>();
		execDocker.mockImplementationOnce(async () => {
			started.resolve();
			return inspect.promise;
		});
		const first = sandbox.check(ISOLATED_CWD, ctx);
		await started.promise;
		expect((await sandbox.runCommand("true", ISOLATED_CWD)).code).toBe(1);
		const response = { code: 0, stdout: PINNED_IMAGE_ID, stderr: "", truncated: false, aborted: false };
		execDocker.mockResolvedValueOnce({ ...response, stdout: "volumes" });
		expect((await sandbox.check(ISOLATED_CWD, ctx)).ok).toBe(false);
		inspect.resolve(response);
		expect(await first).toMatchObject({ ok: false, reason: expect.stringContaining("superseded") });
		expect(() => sandbox.createTools(ISOLATED_CWD)).toThrow(/not verified/);
		expect((await sandbox.check(ISOLATED_CWD, ctx)).ok).toBe(true);
		await expect(
			stale.execute("write", { path: "a", content: "bad" }, undefined, undefined, makeToolContext()),
		).rejects.toThrow(/not verified/);
		expect(calls.some((c) => c.args[0] === "run")).toBe(false);
	});

	it("rejects symlink and replacement directories before Docker can mount them", async () => {
		const root = await mkdtemp(join(await realpath(tmpdir()), "lyra-worker-"));
		const original = `${root}-original`;
		const { execDocker, calls } = makeFakeDocker();
		const sandbox = createDockerNightshiftSandbox({ image: "local", execDocker });
		const ctx = makeExtensionContext();
		try {
			expect((await sandbox.check(root, ctx)).ok).toBe(true);
			await rename(root, original);
			await mkdir(root);
			expect(await sandbox.runCommand("true", root)).toMatchObject({
				code: 1,
				output: expect.stringContaining("changed"),
			});
			expect(() => sandbox.createTools(root)).toThrow(/not verified/);
			await rm(root, { recursive: true });
			await symlink(original, root, "dir");
			expect((await sandbox.check(root, ctx)).ok).toBe(false);
			expect(calls.map((c) => c.args[0])).toEqual(["image"]);
		} finally {
			await rm(root, { recursive: true, force: true });
			await rm(original, { recursive: true, force: true });
		}
	});

	it("pins the inspected sha256 image ID and passes untrusted commands without host shell interpolation", async () => {
		const { execDocker, calls } = makeFakeDocker(async (req) => {
			if (req.args[0] === "image") {
				return { code: 0, stdout: `${PINNED_IMAGE_ID}\n`, stderr: "", truncated: false, aborted: false };
			}
			return { code: 0, stdout: "safe-output\n", stderr: "", truncated: false, aborted: false };
		});
		const sandbox = createDockerNightshiftSandbox({
			image: "lyra-dev:local",
			execDocker,
			checkWorkspaceDir: async () => true,
		});

		const checked = await sandbox.check(ISOLATED_CWD, makeExtensionContext());
		expect(checked.ok).toBe(true);

		const trickyCommand = "echo '$(whoami)' `id`; printf \"ok\"";
		const result = await sandbox.runCommand(trickyCommand, ISOLATED_CWD);
		expect(result).toEqual({ code: 0, output: "safe-output\n" });

		const runCall = calls[1];
		expect(runCall.args).toContain("--pull=never");
		expect(runCall.args).toContain("--network=none");
		expect(runCall.args).toContain(PINNED_IMAGE_ID);
		expect(runCall.args).not.toContain("lyra-dev:local");
		expect(runCall.args.slice(-2)).toEqual(["-c", trickyCommand]);
	});

	it("provisions only the labelled image once before granting access, without host dependencies", async () => {
		const root = await mkdtemp(join(await realpath(tmpdir()), "lyra-deps-"));
		const source = join(root, "image", "node_modules");
		const target = join(root, "checkout", "node_modules");
		const started = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const ok = { code: 0, stdout: "", stderr: "", truncated: false, aborted: false };
		const { execDocker, calls } = makeFakeDocker(async (req) => {
			if (req.args[0] === "image") return { ...ok, stdout: `deps:${PINNED_IMAGE_ID}\n` };
			if (!req.args.includes("--entrypoint=node")) return ok;
			started.resolve();
			await proceed.promise;
			// Exercise the fixed copy script against disposable fixtures, never the real checkout.
			const script = req.args
				.at(-1)!
				.replace("'/opt/lyra/node_modules'", JSON.stringify(source))
				.replace("'/workspace/node_modules'", JSON.stringify(target));
			try {
				runInNewContext(
					script,
					{ require: (name: string) => (name === "node:fs" ? fs : posix) },
					{ timeout: 1000 },
				);
				return ok;
			} catch (error) {
				return { ...ok, code: 1, stderr: String(error) };
			}
		});
		const sandbox = createDockerNightshiftSandbox({
			image: "local",
			execDocker,
			checkWorkspaceDir: async () => true,
		});
		const ctx = makeExtensionContext();
		try {
			await mkdir(join(source, ".bin"), { recursive: true });
			await mkdir(join(root, "checkout"));
			await writeFile(join(source, "cli"), "trusted");
			await symlink("../cli", join(source, ".bin", "cli"));
			const checking = sandbox.check(ISOLATED_CWD, ctx);
			await started.promise;
			expect(() => sandbox.createTools(ISOLATED_CWD)).toThrow(/not verified/);
			expect((await sandbox.runCommand("early", ISOLATED_CWD)).code).not.toBe(0);
			expect((await sandbox.check(ISOLATED_CWD, ctx)).ok).toBe(false);
			proceed.resolve();
			const checked = await checking;
			expect(checked.ok, checked.ok ? checked.label : checked.reason).toBe(true);
			expect(await readlink(join(target, ".bin", "cli"))).toBe("../cli");
			expect(await readFile(join(target, ".bin", "cli"), "utf8")).toBe("trusted");
			await sandbox.runCommand("first", ISOLATED_CWD);
			await sandbox.runCommand("second", ISOLATED_CWD);
			expect(calls.map((c) => c.args[0])).toEqual(["image", "run", "run", "run"]);
			const copy = calls[1].args;
			expect(copy).toEqual(
				expect.arrayContaining([
					"--pull=never",
					"--network=none",
					"--read-only",
					"--entrypoint=node",
					PINNED_IMAGE_ID,
				]),
			);
			expect(copy.filter((arg) => arg.startsWith("type=bind"))).toEqual([
				`type=bind,src=${ISOLATED_CWD},dst=/workspace,bind-recursive=disabled`,
			]);
			expect(calls.slice(2).map((c) => c.args.at(-1))).toEqual(["first", "second"]);
			// No merging with existing files, following tracked links, or exporting image paths.
			await writeFile(join(target, "cli"), "modified");
			expect((await sandbox.check(ISOLATED_CWD, ctx)).ok).toBe(false);
			expect(await readFile(join(target, "cli"), "utf8")).toBe("modified");
			await rm(target, { recursive: true });
			await symlink(root, target);
			expect((await sandbox.check(ISOLATED_CWD, ctx)).ok).toBe(false);
			await rm(target);
			await symlink("../../outside", join(source, "escape"));
			expect(await sandbox.check(ISOLATED_CWD, ctx)).toMatchObject({
				ok: false,
				reason: expect.stringContaining("Unsafe dependency"),
			});
			expect(() => sandbox.createTools(ISOLATED_CWD)).toThrow(/not verified/);
		} finally {
			proceed.resolve();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("does not authorize a checkout after an interrupted dependency copy, even with exit zero", async () => {
		const { execDocker, calls } = makeFakeDocker((req) => ({
			code: 0,
			stdout: req.args[0] === "image" ? `deps:${PINNED_IMAGE_ID}` : "",
			stderr: "",
			aborted: false,
			truncated: req.args[0] === "run",
		}));
		const sandbox = createDockerNightshiftSandbox({
			image: "local",
			execDocker,
			checkWorkspaceDir: async () => true,
		});
		expect(await sandbox.check(ISOLATED_CWD, makeExtensionContext())).toMatchObject({
			ok: false,
			reason: expect.stringContaining("provisioning"),
		});
		expect((await sandbox.runCommand("test", ISOLATED_CWD)).code).not.toBe(0);
		expect(calls.map((c) => c.args[0])).toEqual(["image", "run", "rm"]);
	});

	it("enforces output cap and force-removes the container when output exceeds limit", async () => {
		const { execDocker, calls } = makeFakeDocker(async (req) => {
			if (req.args[0] === "image") {
				return { code: 0, stdout: `${PINNED_IMAGE_ID}\n`, stderr: "", truncated: false, aborted: false };
			}
			if (req.args[0] === "run") {
				return { code: null, stdout: "partial", stderr: "", truncated: true, aborted: false };
			}
			return { code: 0, stdout: "", stderr: "", truncated: false, aborted: false };
		});
		const sandbox = createDockerNightshiftSandbox({
			image: "lyra-dev:local",
			maxOutputBytes: 4096,
			execDocker,
			checkWorkspaceDir: async () => true,
		});

		await sandbox.check(ISOLATED_CWD, makeExtensionContext());
		const res = await sandbox.runCommand("yes", ISOLATED_CWD);
		expect(res.code).toBe(1);
		expect(res.output).toContain("byte cap");

		const rmCall = calls.find((call) => call.args[0] === "rm");
		expect(rmCall).toBeDefined();
		expect(rmCall?.args[1]).toBe("--force");
		expect(rmCall?.args[2]).toMatch(/^lyra-nightshift-/);
	});

	it("cancels and force-removes the container on abort", async () => {
		const controller = new AbortController();
		const { execDocker, calls } = makeFakeDocker(async (req) => {
			if (req.args[0] === "image") {
				return { code: 0, stdout: `${PINNED_IMAGE_ID}\n`, stderr: "", truncated: false, aborted: false };
			}
			if (req.args[0] === "run") {
				return await new Promise<DockerExecResponse>((resolve) => {
					req.signal.addEventListener(
						"abort",
						() => resolve({ code: null, stdout: "", stderr: "", truncated: false, aborted: true }),
						{ once: true },
					);
					setTimeout(() => controller.abort(), 10);
				});
			}
			return { code: 0, stdout: "", stderr: "", truncated: false, aborted: false };
		});
		const sandbox = createDockerNightshiftSandbox({
			image: "lyra-dev:local",
			execDocker,
			checkWorkspaceDir: async () => true,
		});

		await sandbox.check(ISOLATED_CWD, makeExtensionContext());
		const res = await sandbox.runCommand("sleep 60", ISOLATED_CWD, controller.signal);
		expect(res.code).toBe(130);
		expect(res.output).toContain("aborted");

		const rmCall = calls.find((call) => call.args[0] === "rm");
		expect(rmCall?.args[1]).toBe("--force");
	});

	it.each([
		["timeout", "Command timed out", 124],
		["abort", "Command aborted", 130],
		["cap", "Command interrupted", 1],
		["signal", "Command terminated without an exit code", 1],
		["disconnect", "Command terminated without an exit code", 1],
	] as const)("reports %s to shell recovery and blocks further execution", async (kind, status, code) => {
		const { execDocker, calls } = makeFakeDocker(async (req) => {
			const ok = { code: 0, stdout: "", stderr: "", truncated: false, aborted: false };
			if (req.args[0] === "image") return { ...ok, stdout: PINNED_IMAGE_ID };
			if (req.args[0] !== "run") return ok;
			if (kind === "disconnect") throw new Error("Docker transport lost");
			if (kind === "timeout" && !req.signal.aborted) {
				await new Promise<void>((resolve) => req.signal.addEventListener("abort", () => resolve(), { once: true }));
			}
			return {
				code: kind === "signal" ? null : 0,
				stdout: "x".repeat(DEFAULT_MAX_BYTES + 1),
				stderr: "",
				aborted: kind === "abort" || req.signal.aborted,
				truncated: kind === "cap",
			};
		});
		const sandbox = createDockerNightshiftSandbox({
			image: "local",
			execDocker,
			checkWorkspaceDir: async () => true,
		});
		await sandbox.check(ISOLATED_CWD, makeExtensionContext());
		const bash = sandbox.createTools(ISOLATED_CWD).find((tool) => tool.name === "bash")!;
		const result = await bash.execute(
			"shell",
			{ command: "test", timeout: kind === "timeout" ? 0.01 : 10 },
			undefined,
			undefined,
			makeToolContext(),
		);
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining(status) });
		expect(result.structuredContent).toMatchObject({ exit_code: code });
		expect(shellInterrupted(result)).toBe(true);
		expect((await sandbox.runCommand("retry", ISOLATED_CWD)).code).not.toBe(0);
		expect(calls.map((c) => c.args[0])).toEqual(["image", "run", "rm"]);
	});

	it("keeps truncated bash output in memory, including nonzero exit status, without a host log", async () => {
		const dir = await mkdtemp(join(tmpdir(), "lyra-bash-output-"));
		vi.stubEnv("TMPDIR", dir);
		try {
			const { execDocker } = makeFakeDocker();
			const sandbox = createDockerNightshiftSandbox({
				image: "local",
				execDocker,
				checkWorkspaceDir: async () => true,
			});
			await sandbox.check(ISOLATED_CWD, makeExtensionContext());
			const bash = sandbox.createTools(ISOLATED_CWD).find((tool) => tool.name === "bash")!;
			const stdout = `${"x".repeat(DEFAULT_MAX_BYTES + 1)}\nlast line`;
			execDocker.mockResolvedValueOnce({ code: 7, stdout, stderr: "", truncated: false, aborted: false });
			const result = await bash.execute(
				"bash",
				{ command: "test", timeout: 1 },
				undefined,
				undefined,
				makeToolContext(),
			);
			expect(result.isError).toBe(true);
			expect(result.structuredContent).toMatchObject({ truncated: true, exit_code: 7, output: "last line" });
			expect(result.content[0]).toMatchObject({ text: "[output truncated]\nlast line\nCommand exited with code 7" });
			expect(shellInterrupted(result)).toBe(false);
			for (const code of [124, 130]) {
				execDocker.mockResolvedValueOnce({
					code,
					stdout: "Command aborted",
					stderr: "",
					truncated: false,
					aborted: false,
				});
				const exit = await bash.execute("bash", { command: "test" }, undefined, undefined, makeToolContext());
				expect(shellInterrupted(exit)).toBe(false);
				expect(exit.structuredContent).toMatchObject({ exit_code: code });
			}
			expect(await readdir(dir)).toEqual([]);
		} finally {
			vi.unstubAllEnvs();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("does not resolve mutation targets on the host and bounds payloads before dispatch", async () => {
		const root = await mkdtemp(join(await realpath(tmpdir()), "lyra-worker-"));
		try {
			// Host realpath would fail with ELOOP. The sandbox must pass only the lexical path to Docker.
			await symlink("loop", join(root, "loop"));
			const { execDocker, calls } = makeFakeDocker((req) => ({
				code: 0,
				stdout: req.args[0] === "image" ? PINNED_IMAGE_ID : '{"ok":true,"data":{}}',
				stderr: "",
				truncated: false,
				aborted: false,
			}));
			const sandbox = createDockerNightshiftSandbox({ image: "local", execDocker, maxFileBytes: 4096 });
			await sandbox.check(root, makeExtensionContext());
			const tools = new Map(sandbox.createTools(root).map((t) => [t.name, t]));
			const ctx = makeToolContext(root);
			const write = tools.get("write")!;
			const edit = tools.get("edit")!;
			await write.execute("1", { path: "loop", content: "text" }, undefined, undefined, ctx);
			const args = edit.prepareArguments?.({ path: "loop", oldText: "before", newText: "after" });
			await edit.execute("2", args, undefined, undefined, ctx);
			expect(calls.slice(1).map((req) => JSON.parse(req.input!))).toMatchObject([
				{ op: "write", path: "/workspace/loop", content: "text" },
				{ op: "edit", path: "/workspace/loop", edits: [{ oldText: "before", newText: "after" }] },
			]);
			await expect(
				write.execute("3", { path: "a", content: "é".repeat(2049) }, undefined, undefined, ctx),
			).rejects.toThrow(/size limit/);
			await expect(edit.execute("4", { path: "a", edits: [] }, undefined, undefined, ctx)).rejects.toThrow(/edits/);
			await expect(
				write.execute("5", { path: "../outside", content: "text" }, undefined, undefined, ctx),
			).rejects.toThrow(/escapes/);
			expect(calls).toHaveLength(3);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("routes sandboxed read/write/edit/bash/ls/find/grep tools through Docker and blocks path escapes", async () => {
		const files = new Map([["/workspace/src/a.ts", "hello world\n"]]);
		const { execDocker, calls } = makeFakeDocker(async (req) => {
			if (req.args[0] === "image") {
				return { code: 0, stdout: `${PINNED_IMAGE_ID}\n`, stderr: "", truncated: false, aborted: false };
			}
			if (req.args.includes("--entrypoint=sh")) {
				return { code: 0, stdout: "bash-in-docker\n", stderr: "", truncated: false, aborted: false };
			}
			// Only run the fixed Node helper with a virtual filesystem, never a command or a host file.
			expect(req.args.slice(-4, -1)).toEqual([PINNED_IMAGE_ID, "--input-type=commonjs", "-e"]);
			let stdout = "";
			const fs = {
				constants: { R_OK: 4 },
				accessSync() {},
				mkdirSync() {},
				realpathSync: (path: string) => (path.endsWith("/link") ? "/etc/secret" : path),
				lstatSync: (path: string) =>
					path === "/workspace" || path === "/workspace/src" || path.endsWith("/link") || files.has(path),
				statSync: (path: string) => ({
					isFile: () => files.has(path),
					isDirectory: () => !files.has(path),
					size: files.get(path)?.length,
				}),
				readFileSync: (path: string | 0, encoding?: string) =>
					path === 0 ? req.input : encoding ? files.get(path) : Buffer.from(files.get(path)!),
				writeFileSync: (path: string, text: string) => files.set(path, text),
				readdirSync: (path: string) =>
					(path === "/workspace" ? ["src"] : ["a.ts", "b.ts"]).map((name) => ({
						name,
						isDirectory: () => name === "src",
						isFile: () => name !== "src",
						isSymbolicLink: () => false,
					})),
			};
			runInNewContext(
				req.args.at(-1)!,
				{
					Buffer,
					process: {
						stdout: {
							write: (text: string) => {
								stdout += text;
							},
						},
						exit() {},
					},
					require: (name: string) => (name === "node:path" ? { posix } : fs),
				},
				{ timeout: 1000 },
			);
			return { code: 0, stdout, stderr: "", truncated: false, aborted: false };
		});

		const sandbox = createDockerNightshiftSandbox({
			image: "lyra-dev:local",
			execDocker,
			checkWorkspaceDir: async () => true,
		});
		await sandbox.check(ISOLATED_CWD, makeExtensionContext());

		const tools = sandbox.createTools(ISOLATED_CWD);
		expect(tools.map((t) => t.name).sort()).toEqual(["bash", "edit", "find", "grep", "ls", "read", "write"]);

		const byName = new Map(tools.map((t) => [t.name, t]));
		const ctx = makeToolContext();
		for (const factory of [
			createBashToolDefinition,
			createReadToolDefinition,
			createWriteToolDefinition,
			createEditToolDefinition,
			createLsToolDefinition,
			createFindToolDefinition,
			createGrepToolDefinition,
		]) {
			const sdk = factory(ISOLATED_CWD);
			const tool = byName.get(sdk.name);
			expect(tool?.parameters).toEqual(sdk.parameters);
			expect(tool?.outputSchema).toEqual(sdk.outputSchema);
			expect(tool?.renderCall).toBeUndefined();
		}

		const bashRes = await byName.get("bash")!.execute("1", { command: "echo hi" }, undefined, undefined, ctx);
		expect((bashRes.content[0] as { text: string }).text).toContain("bash-in-docker");

		const readRes = await byName.get("read")!.execute("2", { path: "src/a.ts" }, undefined, undefined, ctx);
		expect((readRes.content[0] as { text: string }).text).toContain("hello world");

		const writeRes = await byName
			.get("write")!
			.execute("3", { path: "src/b.ts", content: "new" }, undefined, undefined, ctx);
		expect((writeRes.content[0] as { text: string }).text).toContain("Successfully wrote");

		const editRes = await byName
			.get("edit")!
			.execute("4", { path: "src/a.ts", edits: [{ oldText: "hello", newText: "hi" }] }, undefined, undefined, ctx);
		expect((editRes.content[0] as { text: string }).text).toContain("Successfully replaced");

		expect(files.get("/workspace/src/b.ts")).toBe("new");
		expect(files.get("/workspace/src/a.ts")).toBe("hi world\n");
		const grepRes = await byName.get("grep")!.execute("5", { pattern: "hi" }, undefined, undefined, ctx);
		expect(grepRes.content[0]).toMatchObject({ text: "src/a.ts:1:hi world" });

		const ls = await byName.get("ls")!.execute("7", {}, undefined, undefined, ctx);
		expect(ls.content[0]).toMatchObject({ text: "src/" });
		const find = await byName.get("find")!.execute("8", { pattern: "*.ts" }, undefined, undefined, ctx);
		expect(find.content[0]).toMatchObject({ text: "src/a.ts\nsrc/b.ts" });
		expect(calls.filter((c) => c.input).map((c) => JSON.parse(c.input ?? "{}").op)).toEqual([
			"access",
			"read",
			"write",
			"edit",
			"grep",
			"ls",
			"find",
		]);

		await expect(
			byName.get("write")!.execute("9", { path: "link", content: "bad" }, undefined, undefined, ctx),
		).rejects.toThrow(/symlink escapes/i);
		const edits = [
			{ oldText: "hi", newText: "A" },
			{ oldText: "hi world", newText: "B" },
		];
		await expect(
			byName.get("edit")!.execute("10", { path: "src/a.ts", edits }, undefined, undefined, ctx),
		).rejects.toThrow(/overlapping/i);
		expect(files.get("/workspace/src/a.ts")).toBe("hi world\n");

		// Path escape is rejected before spawning Docker.
		const callsBeforeEscape = calls.length;
		await expect(
			byName.get("read")!.execute("6", { path: "../../etc/passwd" }, undefined, undefined, ctx),
		).rejects.toThrow(/escapes/i);
		expect(calls.length).toBe(callsBeforeEscape);
	});
});

describe("runner sandboxTools fail-closed enforcement", () => {
	const fakeModel = {
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 8192,
	} as unknown as RunSubHarnessOptions["defaultModel"];

	function stubTool(name: string): ToolDefinition {
		return {
			name,
			label: name,
			description: `sandboxed ${name}`,
			parameters: Type.Object({}),
			async execute() {
				return { content: [{ type: "text", text: "ok" }], details: undefined };
			},
		};
	}

	it("rejects unsupported tools and wildcards with zero host tool fallback", async () => {
		const pool = new SubHarnessSessionPool();
		const res = await runSubHarness(BROWSER_SUB_HARNESS, "inspect page", {
			cwd: ISOLATED_CWD,
			defaultModel: fakeModel,
			sessionKey: "should-be-ignored",
			sessionPool: pool,
			sandboxTools: [stubTool("read"), stubTool("bash")],
		});

		expect(res.kind).toBe("failed");
		if (res.kind === "failed") {
			expect(res.error).toContain("Sandboxed execution does not support tool(s)");
			expect(res.error).toContain("refusing host tool fallback");
		}
		expect(pool.size()).toBe(0);
	});

	it("rejects a coding harness when sandboxTools omits a required tool", async () => {
		const customSpec: SubHarnessSpec = {
			...CODING_SUB_HARNESS,
			tools: { kind: "allowlist", tools: ["read", "powershell"] },
		};
		const res = await runSubHarness(customSpec, "run script", {
			cwd: ISOLATED_CWD,
			defaultModel: fakeModel,
			sandboxTools: [stubTool("read"), stubTool("bash"), stubTool("write"), stubTool("edit")],
		});

		expect(res.kind).toBe("failed");
		if (res.kind === "failed") {
			expect(res.error).toContain("powershell");
			expect(res.error).toContain("refusing host tool fallback");
		}
	});

	it("rejects duplicate tool names in sandboxTools", async () => {
		const res = await runSubHarness(VERIFY_SUB_HARNESS, "verify", {
			cwd: ISOLATED_CWD,
			defaultModel: fakeModel,
			sandboxTools: [stubTool("read"), stubTool("read")],
		});
		expect(res.kind).toBe("failed");
		if (res.kind === "failed") {
			expect(res.error).toContain("duplicate or empty tool name");
		}
	});
});

describe("nightshift executor integration with Docker sandbox", () => {
	it("runs git checks, integration checks, and forwards sandboxTools to runner without session pooling", async () => {
		const { execDocker, calls } = makeFakeDocker(async (req) => {
			if (req.args[0] === "image") {
				return { code: 0, stdout: `${PINNED_IMAGE_ID}\n`, stderr: "", truncated: false, aborted: false };
			}
			const cmd = req.args[req.args.length - 1] ?? "";
			if (cmd.includes("git rev-parse --abbrev-ref HEAD")) {
				return { code: 0, stdout: "\nHEAD\n", stderr: "", truncated: false, aborted: false };
			}
			if (cmd === "git rev-parse --verify HEAD") {
				return { code: 0, stdout: `${INITIAL_GIT_SHA}\n`, stderr: "", truncated: false, aborted: false };
			}
			if (cmd.includes("ls-files") && cmd.includes("sha256")) {
				return { code: 0, stdout: `${"1".repeat(64)}\n`, stderr: "", truncated: false, aborted: false };
			}
			if (cmd === "git status --porcelain") {
				return { code: 0, stdout: " M src/app.ts\n", stderr: "", truncated: false, aborted: false };
			}
			if (cmd === "npm run check") {
				return { code: 0, stdout: "ok\n", stderr: "", truncated: false, aborted: false };
			}
			return { code: 0, stdout: "", stderr: "", truncated: false, aborted: false };
		});

		const sandbox = createDockerNightshiftSandbox({
			image: "lyra-dev:local",
			execDocker,
			checkWorkspaceDir: async () => true,
		});

		const capturedOptions: RunSubHarnessOptions[] = [];
		const runnerExecute = vi.fn(
			async (request: InvokeHarnessRequest, options: RunSubHarnessOptions = {}): Promise<InvokeHarnessOutcome> => {
				capturedOptions.push(options);
				if (request.kind === "single") {
					return {
						mode: "single",
						results: [
							{
								kind: "completed",
								harnessId: "coding",
								task: request.task.task,
								output: "Implemented.",
								handoffNote: "",
								turns: 1,
								usage: createEmptyUsage(),
							},
						],
						usage: createEmptyUsage(),
					};
				}
				return {
					mode: "parallel",
					results: [
						{
							kind: "completed",
							harnessId: "verify",
							task: "verify",
							output: "npm run check: exit 0",
							handoffNote: "",
							turns: 1,
							usage: createEmptyUsage(),
						},
						{
							kind: "completed",
							harnessId: "reviewer",
							task: "review",
							output: '<review verdict="approve">Clean.</review>',
							handoffNote: "",
							turns: 1,
							usage: createEmptyUsage(),
						},
					],
					usage: createEmptyUsage(),
				};
			},
		);

		const task: Task = {
			id: "t1",
			title: "Sandboxed feature",
			criteria: ["Passes checks in Docker"],
			dependsOn: [],
			areas: ["src/app.ts"],
			mode: "afk",
			status: "running",
			evidence: [],
		};
		const flow: Flow = {
			mode: "autonomous",
			brief: "Docker nightshift",
			prd: "Run in Docker.",
			tasks: [task],
			approved: true,
			archived: false,
		};

		const routing: RequestRouting = {
			policy: { enabled: false, allowPaid: false, allowCrossProvider: false, models: [] },
			health: new ProviderHealthTracker(),
			remaining: () => ({ maxTotalTokens: 100_000, maxCostUsd: 5 }),
			notify: vi.fn(),
		};

		const deps: NightshiftExecutorDeps = {
			runner: { execute: runnerExecute },
			registry: new HarnessRegistry({
				cwd: HOST_CWD,
				builtins: [CODING_SUB_HARNESS, VERIFY_SUB_HARNESS, REVIEWER_SUB_HARNESS],
			}),
			specialists: new SpecialistSession(),
			routing: () => routing,
			sandbox,
			isolateWorkspace: async () => [ISOLATED_CWD],
			detectVerification: () => [{ kind: "check", command: "npm run check", source: "package.json" }],
			maxFixRounds: 0,
		};

		const result = await createExecutor(deps)(task, makeExtensionContext(flow));
		expect(result.ok, result.evidence.join("\n")).toBe(true);
		expect(result.evidence.some((line) => line.includes("sandbox: docker (lyra-dev:local"))).toBe(true);
		expect(
			result.evidence.some((line) => line.includes("integration checks (round 1): passed (npm run check: exit 0)")),
		).toBe(true);

		expect(capturedOptions.length).toBeGreaterThan(0);
		for (const opt of capturedOptions) {
			expect(opt.cwd).toBe(ISOLATED_CWD);
			expect(opt.sessionKey).toBeUndefined();
			expect(opt.sessionPool).toBeUndefined();
			expect(opt.sandboxTools?.map((t) => t.name).sort()).toEqual([
				"bash",
				"edit",
				"find",
				"grep",
				"ls",
				"read",
				"write",
			]);
		}

		// Verify all git checks and npm run check executed via docker run --pull=never --network=none.
		const dockerRunCommands = calls.filter((c) => c.args[0] === "run").map((c) => c.args[c.args.length - 1]);
		expect(dockerRunCommands).toContain("git rev-parse --verify HEAD");
		expect(dockerRunCommands).toContain("npm run check");
		expect(dockerRunCommands).toContain("git status --porcelain");
	});
});
