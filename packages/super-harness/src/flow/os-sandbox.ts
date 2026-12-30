// Zero-setup OS-native sandbox for Lyra /nightshift and /autopilot (macOS Seatbelt / Linux bwrap).
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	defineTool,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { isPathInsideWorkspace } from "../guardrails.ts";
import { sanitizeBoundedText } from "../worker-reports.ts";
import type { NightshiftSandbox, SandboxCheckResult, SandboxCommandResult } from "./execute.ts";

export const NIGHTSHIFT_OS_SANDBOX_ENV = "LYRA_NIGHTSHIFT_OS_SANDBOX";
export const NIGHTSHIFT_OS_SANDBOX_FLAG = "--nightshift-os-sandbox";

const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const MAX_COMMAND_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec";
const BWRAP_BIN = "bwrap";

export interface OsSandboxExecRequest {
	binary: string;
	args: readonly string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	signal: AbortSignal;
	maxOutputBytes: number;
}

export interface OsSandboxExecResponse {
	code: number | null;
	stdout: string;
	stderr: string;
	truncated: boolean;
	aborted: boolean;
}

export type OsSandboxExecutor = (request: OsSandboxExecRequest) => Promise<OsSandboxExecResponse>;

export interface OsNightshiftSandboxOptions {
	/** Target platform override for offline tests (defaults to `process.platform`). */
	platform?: NodeJS.Platform;
	/** Per-command wall-clock timeout in ms (default: 120_000, max: 300_000). */
	commandTimeoutMs?: number;
	/** Max combined stdout/stderr bytes per command (default: 512 KiB). */
	maxOutputBytes?: number;
	/** Optional custom subprocess executor for offline testing. */
	execProcess?: OsSandboxExecutor;
	/** Optional workspace directory check override for offline testing. */
	checkWorkspaceDir?: (workspacePath: string) => Promise<string | undefined>;
	/** Optional per-sandbox scratch dir override for offline testing. */
	scratchDir?: string;
}

export interface NightshiftOsSandboxCliResult {
	args: string[];
	enabled: boolean;
}

/** Strip `--nightshift-os-sandbox` from CLI arguments and report whether OS sandboxing was requested. */
export function applyNightshiftOsSandboxCliArg(rawArgs: readonly string[]): NightshiftOsSandboxCliResult {
	const args: string[] = [];
	let enabled = false;
	for (const arg of rawArgs) {
		if (arg === NIGHTSHIFT_OS_SANDBOX_FLAG) {
			enabled = true;
			continue;
		}
		args.push(arg);
	}
	return { args, enabled };
}

/** Resolve an OS-native Night Shift sandbox when `LYRA_NIGHTSHIFT_OS_SANDBOX=1` is set. */
export function resolveEnvOsNightshiftSandbox(env: NodeJS.ProcessEnv = process.env): NightshiftSandbox | undefined {
	const raw = env[NIGHTSHIFT_OS_SANDBOX_ENV]?.trim().toLowerCase();
	if (raw === "1" || raw === "true" || raw === "yes") {
		return createOsNightshiftSandbox();
	}
	return undefined;
}

function assertSafeSeatbeltPath(path: string, label: string): string {
	if (!isAbsolute(path) || /["\\\p{C}]/u.test(path)) {
		throw new Error(`Unsafe ${label} path for macOS sandbox profile.`);
	}
	return path;
}

/** Build a strict macOS Seatbelt profile: network denied, writes restricted to workspace, scratchDir, and /dev/null. */
export function buildDarwinSeatbeltProfile(workspacePath: string, scratchDir: string): string {
	const ws = assertSafeSeatbeltPath(workspacePath, "workspace");
	const scratch = assertSafeSeatbeltPath(scratchDir, "scratch");
	return [
		"(version 1)",
		"(deny default)",
		"(allow process-exec process-fork signal sysctl-read mach-lookup)",
		"(allow file-read*)",
		"(deny network*)",
		`(allow file-write* (subpath "${ws}") (subpath "${scratch}") (literal "/dev/null"))`,
	].join("\n");
}

/** Build Linux bubblewrap arguments: network unshared, root read-only, writes bound only to workspace and scratchDir. */
export function buildLinuxBwrapArgs(workspacePath: string, scratchDir: string, command: string): string[] {
	return [
		"--unshare-net",
		"--die-with-parent",
		"--ro-bind",
		"/",
		"/",
		"--dev",
		"/dev",
		"--proc",
		"/proc",
		"--tmpfs",
		"/tmp",
		"--bind",
		workspacePath,
		workspacePath,
		"--bind",
		scratchDir,
		scratchDir,
		"--chdir",
		workspacePath,
		"--",
		"sh",
		"-lc",
		command,
	];
}

function defaultExecProcess(request: OsSandboxExecRequest): Promise<OsSandboxExecResponse> {
	return new Promise((resolvePromise) => {
		const child = spawn(request.binary, [...request.args], {
			cwd: request.cwd,
			env: request.env,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let totalBytes = 0;
		let truncated = false;
		let aborted = false;

		const killChild = () => {
			aborted = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// Process already exited.
			}
		};

		if (request.signal.aborted) {
			killChild();
		} else {
			request.signal.addEventListener("abort", killChild, { once: true });
		}

		const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
			if (totalBytes >= request.maxOutputBytes) {
				truncated = true;
				return;
			}
			const remaining = request.maxOutputBytes - totalBytes;
			if (chunk.length > remaining) {
				chunks.push(chunk.subarray(0, remaining));
				totalBytes += remaining;
				truncated = true;
				return;
			}
			chunks.push(chunk);
			totalBytes += chunk.length;
		};

		child.stdout?.on("data", collect(stdoutChunks));
		child.stderr?.on("data", collect(stderrChunks));

		child.on("error", (error) => {
			request.signal.removeEventListener("abort", killChild);
			resolvePromise({
				code: null,
				stdout: "",
				stderr: error.message,
				truncated: false,
				aborted,
			});
		});

		child.on("close", (code) => {
			request.signal.removeEventListener("abort", killChild);
			resolvePromise({
				code,
				stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
				stderr: Buffer.concat(stderrChunks).toString("utf-8"),
				truncated,
				aborted,
			});
		});
	});
}

async function defaultCheckWorkspaceDir(workspacePath: string): Promise<string | undefined> {
	try {
		const stat = await lstat(workspacePath);
		if (!stat.isDirectory()) return undefined;
		return await realpath(workspacePath);
	} catch {
		return undefined;
	}
}

function minimalEnv(scratchDir: string): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: scratchDir,
		TMPDIR: scratchDir,
		LANG: process.env.LANG ?? "en_US.UTF-8",
	};
}

function wrapPathGuardedTool<TParams extends TSchema, TDetails, TState>(
	tool: ToolDefinition<TParams, TDetails, TState>,
	workspaceRoot: string,
	scratchDir: string,
): ToolDefinition {
	return defineTool({
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const record = params as Record<string, unknown>;
			const targetPath = typeof record.path === "string" ? record.path : "";
			if (targetPath) {
				const allowed =
					isPathInsideWorkspace(targetPath, workspaceRoot) || isPathInsideWorkspace(targetPath, scratchDir);
				if (!allowed) {
					return {
						content: [
							{
								type: "text",
								text: `OS sandbox blocked ${tool.name} outside isolated workspace: "${targetPath}".`,
							},
						],
						details: { blocked: true },
					};
				}
			}
			return tool.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	}) as ToolDefinition;
}

/**
 * Create a zero-setup OS-native NightshiftSandbox using macOS Seatbelt (`sandbox-exec`)
 * or Linux `bubblewrap` (`bwrap`). Fails closed on unsupported platforms or missing binaries.
 */
export function createOsNightshiftSandbox(options: OsNightshiftSandboxOptions = {}): NightshiftSandbox {
	const platform = options.platform ?? process.platform;
	const timeoutMs = Math.min(options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS);
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
	const execProcess = options.execProcess ?? defaultExecProcess;
	const checkWorkspaceDir = options.checkWorkspaceDir ?? defaultCheckWorkspaceDir;
	const verifiedWorkspaces = new Map<string, string>();

	let scratchPath = options.scratchDir;
	const getScratchDir = (): string => {
		if (!scratchPath) {
			scratchPath = mkdtempSync(join(tmpdir(), "lyra-os-sandbox-"));
		}
		return scratchPath;
	};

	const execInSandbox = async (
		command: string,
		canonicalWorkspace: string,
		signal?: AbortSignal,
	): Promise<SandboxCommandResult> => {
		const scratch = getScratchDir();
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

		let binary: string;
		let args: string[];
		if (platform === "darwin") {
			binary = SANDBOX_EXEC_BIN;
			args = ["-p", buildDarwinSeatbeltProfile(canonicalWorkspace, scratch), "sh", "-lc", command];
		} else if (platform === "linux") {
			binary = BWRAP_BIN;
			args = buildLinuxBwrapArgs(canonicalWorkspace, scratch, command);
		} else {
			return { code: 1, output: `OS sandbox unsupported on platform "${platform}".` };
		}

		const res = await execProcess({
			binary,
			args,
			cwd: canonicalWorkspace,
			env: minimalEnv(scratch),
			signal: combinedSignal,
			maxOutputBytes,
		});

		const combined = [res.stdout, res.stderr].filter(Boolean).join(res.stdout && res.stderr ? "\n" : "");
		const suffix = res.aborted ? "\n[aborted or timed out]" : res.truncated ? "\n[output truncated]" : "";
		return {
			code: res.aborted ? 124 : (res.code ?? 1),
			output: `${combined}${suffix}`,
		};
	};

	return {
		async check(workspacePath: string, _ctx: ExtensionContext): Promise<SandboxCheckResult> {
			if (platform !== "darwin" && platform !== "linux") {
				return {
					ok: false,
					reason: `OS sandbox is only supported on macOS (sandbox-exec) and Linux (bwrap); current platform: ${platform}.`,
				};
			}
			const canonical = await checkWorkspaceDir(workspacePath);
			if (!canonical) {
				return {
					ok: false,
					reason: `OS sandbox workspace is missing or not a directory: ${sanitizeBoundedText(workspacePath, 120)}`,
				};
			}

			const probe = await execInSandbox("true", canonical);
			if (probe.code !== 0) {
				return {
					ok: false,
					reason: `OS sandbox (${platform === "darwin" ? "sandbox-exec" : "bwrap"}) unavailable: ${sanitizeBoundedText(probe.output, 160)}`,
				};
			}

			verifiedWorkspaces.set(resolve(workspacePath), canonical);
			return { ok: true, label: platform === "darwin" ? "macos-seatbelt" : "linux-bwrap" };
		},

		async runCommand(command: string, workspacePath: string, signal?: AbortSignal): Promise<SandboxCommandResult> {
			const canonical = verifiedWorkspaces.get(resolve(workspacePath));
			if (!canonical) {
				return { code: 1, output: "OS sandbox workspace was not verified via check(); refusing execution." };
			}
			return execInSandbox(command, canonical, signal);
		},

		createTools(workspacePath: string): readonly ToolDefinition[] {
			const canonical = verifiedWorkspaces.get(resolve(workspacePath));
			if (!canonical) {
				throw new Error("OS sandbox workspace was not verified via check(); refusing tool creation.");
			}
			const scratch = getScratchDir();
			const bashBase = createBashToolDefinition(canonical);
			const sandboxBash = defineTool({
				name: bashBase.name,
				label: bashBase.label,
				description: bashBase.description,
				parameters: bashBase.parameters as TSchema,
				async execute(_toolCallId, params, signal) {
					const command =
						typeof (params as { command?: unknown }).command === "string"
							? (params as { command: string }).command
							: "";
					const result = await execInSandbox(command, canonical, signal);
					return {
						content: [{ type: "text", text: result.output || `(exit ${result.code})` }],
						details: { exitCode: result.code },
					};
				},
			});

			return [
				wrapPathGuardedTool(createReadToolDefinition(canonical), canonical, scratch),
				wrapPathGuardedTool(createWriteToolDefinition(canonical), canonical, scratch),
				wrapPathGuardedTool(createEditToolDefinition(canonical), canonical, scratch),
				wrapPathGuardedTool(createGrepToolDefinition(canonical), canonical, scratch),
				wrapPathGuardedTool(createFindToolDefinition(canonical), canonical, scratch),
				wrapPathGuardedTool(createLsToolDefinition(canonical), canonical, scratch),
				sandboxBash,
			];
		},
	};
}
