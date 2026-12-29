// Production opt-in Docker isolation for Lyra /nightshift workers and verification checks.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	defineTool,
	type ExtensionContext,
	type GrepToolInput,
	type ToolDefinition,
	truncateHead,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { isPathInsideWorkspace } from "../guardrails.ts";
import { sanitizeBoundedText } from "../worker-reports.ts";
import type { NightshiftSandbox, SandboxCheckResult, SandboxCommandResult } from "./execute.ts";

export const NIGHTSHIFT_DOCKER_IMAGE_ENV = "LYRA_NIGHTSHIFT_DOCKER_IMAGE";
export const NIGHTSHIFT_DOCKER_IMAGE_FLAG = "--nightshift-docker-image";

const CONTAINER_WORKSPACE = "/workspace";
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const MAX_COMMAND_TIMEOUT_MS = 300_000;
const DEFAULT_FS_TIMEOUT_MS = 30_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_CPUS = "2";
const DEFAULT_MEMORY = "2g";
const DEFAULT_PIDS_LIMIT = 256;
const DEFAULT_NOFILE_LIMIT = "1024:1024";
const DEFAULT_TMPFS_SIZE = "256m";
// A /nightshift batch has at most eight workers. Do not retain grants for every past batch.
const MAX_VERIFIED_WORKSPACES = 8;

const IMAGE_FORMAT =
	'{{if .Config.Volumes}}volumes{{else}}{{with .Config.Labels}}{{if eq (index . "lyra.nightshift.node_modules") "1"}}deps:{{end}}{{end}}{{.Id}}{{end}}';
const DOCKER_SHA_RE = /^sha256:[a-f0-9]{64}$/;
const DOCKER_IMAGE_REF_RE =
	/^(?:sha256:[a-f0-9]{64}|[a-z0-9][a-z0-9._/-]{0,254}(?::[a-zA-Z0-9_.-]{1,128})?(?:@sha256:[a-f0-9]{64})?)$/;

export interface DockerExecRequest {
	args: readonly string[];
	env: NodeJS.ProcessEnv;
	signal: AbortSignal;
	input?: string;
	maxOutputBytes: number;
	onData?: (chunk: Buffer) => void;
}

export interface DockerExecResponse {
	code: number | null;
	stdout: string;
	stderr: string;
	truncated: boolean;
	aborted: boolean;
}

export type DockerExecutor = (request: DockerExecRequest) => Promise<DockerExecResponse>;

export interface DockerNightshiftSandboxOptions {
	/** Explicit trusted local Docker image name, tag, digest, or sha256 ID. Never pulled. */
	image: string;
	/** Per-command wall-clock timeout in ms (default: 120_000, max: 300_000). */
	commandTimeoutMs?: number;
	/** Per-file-operation timeout in ms (default: 30_000). */
	fsTimeoutMs?: number;
	/** Max combined stdout/stderr bytes per command (default: 512 KiB). */
	maxOutputBytes?: number;
	/** Max file bytes for sandboxed read/write helpers (default: 2 MiB). */
	maxFileBytes?: number;
	/** CPU quota passed to `--cpus` (default: "2"). */
	cpus?: string;
	/** Memory limit passed to `--memory` and `--memory-swap` (default: "2g"). */
	memory?: string;
	/** PID limit passed to `--pids-limit` (default: 256). */
	pidsLimit?: number;
	/** Optional explicit container `--user` (`uid:gid`). Defaults to host non-root uid:gid when available. */
	user?: string;
	/** Optional custom Docker process executor for offline testing. */
	execDocker?: DockerExecutor;
	/** Directory check override for offline executors only. */
	checkWorkspaceDir?: (workspacePath: string) => Promise<boolean>;
}

export interface NightshiftDockerCliResult {
	args: string[];
	image?: string;
	error?: string;
}

/** Validate an operator-supplied local Docker image reference without shell metacharacters or flags. */
export function isValidDockerImageRef(image: string): boolean {
	const trimmed = image.trim();
	if (!trimmed || trimmed.startsWith("-")) return false;
	return DOCKER_IMAGE_REF_RE.test(trimmed);
}

/**
 * Parse and strip `--nightshift-docker-image <image>` (or `=<image>`) from Lyra CLI arguments.
 * Fails closed with an error if the flag is missing a value or contains an invalid image reference.
 */
export function applyNightshiftDockerCliArg(rawArgs: readonly string[]): NightshiftDockerCliResult {
	const args: string[] = [];
	let image: string | undefined;

	for (let i = 0; i < rawArgs.length; i++) {
		const arg = rawArgs[i];
		if (arg === NIGHTSHIFT_DOCKER_IMAGE_FLAG) {
			const next = rawArgs[i + 1];
			if (!next || next.startsWith("-")) {
				return {
					args: [],
					error: `Usage: ${NIGHTSHIFT_DOCKER_IMAGE_FLAG} <trusted-local-docker-image>`,
				};
			}
			image = next.trim();
			i += 1;
			continue;
		}
		if (arg.startsWith(`${NIGHTSHIFT_DOCKER_IMAGE_FLAG}=`)) {
			image = arg.slice(NIGHTSHIFT_DOCKER_IMAGE_FLAG.length + 1).trim();
			continue;
		}
		args.push(arg);
	}

	if (image !== undefined && !isValidDockerImageRef(image)) {
		return {
			args: [],
			error: `Invalid ${NIGHTSHIFT_DOCKER_IMAGE_FLAG} value "${sanitizeBoundedText(image, 80)}": expected a trusted local Docker image name, tag, or sha256 ID.`,
		};
	}

	return { args, ...(image !== undefined ? { image } : {}) };
}

/** Resolve an opt-in Docker nightshift sandbox from `LYRA_NIGHTSHIFT_DOCKER_IMAGE` when set. */
export function resolveEnvDockerNightshiftSandbox(env: NodeJS.ProcessEnv = process.env): NightshiftSandbox | undefined {
	const raw = env[NIGHTSHIFT_DOCKER_IMAGE_ENV];
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	return createDockerNightshiftSandbox({ image: trimmed });
}

/** Translate a host or `/workspace` path into a normalized POSIX path inside `/workspace`, rejecting escapes. */
export function toContainerPath(inputPath: string, workspacePath: string): string {
	if (!inputPath || inputPath.includes("\0")) {
		throw new Error("Invalid path: empty or contains null byte.");
	}
	if (inputPath === CONTAINER_WORKSPACE || inputPath.startsWith(`${CONTAINER_WORKSPACE}/`)) {
		const normalized = posix.normalize(inputPath);
		if (normalized === CONTAINER_WORKSPACE || normalized.startsWith(`${CONTAINER_WORKSPACE}/`)) {
			return normalized;
		}
		throw new Error(`Path escapes isolated container workspace: "${inputPath}"`);
	}
	const resolvedWorkspace = resolve(workspacePath);
	const resolvedTarget = isAbsolute(inputPath) ? resolve(inputPath) : resolve(resolvedWorkspace, inputPath);
	const rel = relative(resolvedWorkspace, resolvedTarget);
	if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
		throw new Error(`Path escapes isolated workspace: "${inputPath}"`);
	}
	if (!rel) return CONTAINER_WORKSPACE;
	const posixRel = rel.split(sep).join("/");
	const normalized = posix.normalize(`${CONTAINER_WORKSPACE}/${posixRel}`);
	if (normalized !== CONTAINER_WORKSPACE && !normalized.startsWith(`${CONTAINER_WORKSPACE}/`)) {
		throw new Error(`Path escapes isolated container workspace: "${inputPath}"`);
	}
	return normalized;
}

/** Build hardened `docker run` arguments mounting only the isolated checkout with no network and no pull. */
export function buildDockerRunArgs(params: {
	containerName: string;
	image: string;
	workspacePath: string;
	entrypoint: string;
	entrypointArgs: readonly string[];
	cpus: string;
	memory: string;
	pidsLimit: number;
	user?: string;
}): string[] {
	if (!isValidMountPath(params.workspacePath)) {
		throw new Error("Isolated workspace path contains unsafe characters for Docker bind mount.");
	}
	if (!DOCKER_SHA_RE.test(params.image)) throw new Error("Expected a pinned Docker image ID");
	const args = [
		"run",
		"--rm",
		"--pull=never",
		"--interactive",
		"--name",
		params.containerName,
		"--network=none",
		"--read-only",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
		`--pids-limit=${params.pidsLimit}`,
		`--cpus=${params.cpus}`,
		`--memory=${params.memory}`,
		`--memory-swap=${params.memory}`,
		`--ulimit=nofile=${DEFAULT_NOFILE_LIMIT}`,
		"--log-driver=none",
		"--no-healthcheck",
		`--workdir=${CONTAINER_WORKSPACE}`,
		"--env=HOME=/tmp",
		"--env=TMPDIR=/tmp",
		"--env=GIT_CONFIG_NOSYSTEM=1",
		"--env=GIT_CONFIG_GLOBAL=/dev/null",
		"--env=GIT_TERMINAL_PROMPT=0",
		"--env=GIT_CONFIG_COUNT=2",
		"--env=GIT_CONFIG_KEY_0=safe.directory",
		`--env=GIT_CONFIG_VALUE_0=${CONTAINER_WORKSPACE}`,
		"--env=GIT_CONFIG_KEY_1=core.hooksPath",
		"--env=GIT_CONFIG_VALUE_1=/dev/null",
		"--tmpfs",
		`/tmp:rw,nosuid,nodev,size=${DEFAULT_TMPFS_SIZE}`,
		"--mount",
		`type=bind,src=${params.workspacePath},dst=${CONTAINER_WORKSPACE},bind-recursive=disabled`,
	];
	if (params.user) {
		args.push(`--user=${params.user}`);
	}
	args.push(`--entrypoint=${params.entrypoint}`, params.image, ...params.entrypointArgs);
	return args;
}

/**
 * Create a production opt-in Docker `NightshiftSandbox`.
 * - Requires an explicit trusted local Docker image (never pulls).
 * - Runs all git checks, integration checks, and worker tools (`bash`, `read`, `write`, `edit`, `ls`, `find`, `grep`)
 *   inside ephemeral `--network=none` containers mounting only the isolated checkout.
 * - Fails closed when Docker or the local image is unavailable, enforces timeouts/output caps, and removes containers on cancel.
 */
export function createDockerNightshiftSandbox(
	options: DockerNightshiftSandboxOptions,
): NightshiftSandbox & Required<Pick<NightshiftSandbox, "createTools">> {
	const configuredImage = options.image.trim();
	const commandTimeoutMs = clampPositiveInt(
		options.commandTimeoutMs,
		DEFAULT_COMMAND_TIMEOUT_MS,
		1_000,
		MAX_COMMAND_TIMEOUT_MS,
	);
	const fsTimeoutMs = clampPositiveInt(options.fsTimeoutMs, DEFAULT_FS_TIMEOUT_MS, 1_000, MAX_COMMAND_TIMEOUT_MS);
	const maxOutputBytes = clampPositiveInt(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 4_096, 8 * 1024 * 1024);
	const maxFileBytes = clampPositiveInt(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES, 4_096, 16 * 1024 * 1024);
	const cpus = options.cpus?.trim() || DEFAULT_CPUS;
	const memory = options.memory?.trim() || DEFAULT_MEMORY;
	const pidsLimit = clampPositiveInt(options.pidsLimit, DEFAULT_PIDS_LIMIT, 16, 4096);
	const user = options.user ?? defaultContainerUser();
	const execDocker = options.execDocker ?? execDockerProcess;
	const checkWorkspaceDir = options.execDocker && options.checkWorkspaceDir;
	type Directory = { source: string; dev: bigint; ino: bigint };
	type Workspace = Directory & { path: string; image: string };
	const verified = new Map<string, Workspace>();
	const pending = new Map<string, symbol>();
	const provisioning = new Set<string>();

	async function inspectWorkspace(path: string): Promise<Directory | undefined> {
		try {
			if (checkWorkspaceDir) {
				return (await checkWorkspaceDir(path)) ? { source: path, dev: 0n, ino: 0n } : undefined;
			}
			// isolateParallel creates a private checkout directly under the canonical temporary directory.
			const source = await realpath(path);
			if (dirname(source) !== (await realpath(tmpdir()))) return undefined;
			const info = await lstat(path, { bigint: true });
			if (!info.isDirectory()) return undefined;
			return { source, dev: info.dev, ino: info.ino };
		} catch {
			return undefined;
		}
	}

	async function withIsolatedDockerConfig<T>(fn: (dockerConfigDir: string) => Promise<T>): Promise<T> {
		const dir = await mkdtemp(join(tmpdir(), "lyra-nightshift-docker-"));
		try {
			return await fn(dir);
		} finally {
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	}

	function minimalDockerEnv(dockerConfigDir: string): NodeJS.ProcessEnv {
		return {
			...(process.env.PATH ? { PATH: process.env.PATH } : {}),
			DOCKER_CONFIG: dockerConfigDir,
		};
	}

	async function forceRemoveContainer(dockerConfigDir: string, containerName: string): Promise<void> {
		try {
			await execDocker({
				args: ["rm", "--force", containerName],
				env: minimalDockerEnv(dockerConfigDir),
				signal: AbortSignal.timeout(DEFAULT_CLEANUP_TIMEOUT_MS),
				maxOutputBytes: 16 * 1024,
			});
		} catch {
			// Best-effort cleanup; container may already have exited with --rm.
		}
	}

	async function runContainer(params: {
		workspace: Workspace | undefined;
		preflightAttempt?: symbol;
		entrypoint: string;
		entrypointArgs: readonly string[];
		timeoutMs: number;
		maxBytes: number;
		signal?: AbortSignal;
		input?: string;
	}): Promise<{
		code: number | null;
		stdout: string;
		stderr: string;
		truncated: boolean;
		timedOut: boolean;
		aborted: boolean;
	}> {
		const { workspace } = params;
		const authorized = (grant: Workspace) =>
			params.preflightAttempt !== undefined
				? pending.get(grant.path) === params.preflightAttempt
				: verified.get(grant.path) === grant;
		if (!workspace || !authorized(workspace)) {
			throw new Error("blocked: Docker sandbox not verified via check() for this workspace");
		}
		if (params.signal?.aborted) {
			return { code: 130, stdout: "", stderr: "aborted", truncated: false, timedOut: false, aborted: true };
		}

		const containerName = `lyra-nightshift-${randomUUID()}`;
		const args = buildDockerRunArgs({
			containerName,
			image: workspace.image,
			workspacePath: workspace.source,
			entrypoint: params.entrypoint,
			entrypointArgs: params.entrypointArgs,
			cpus,
			memory,
			pidsLimit,
			user,
		});

		const deadline = AbortSignal.timeout(params.timeoutMs);
		const combinedSignal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;

		return withIsolatedDockerConfig(async (dockerConfigDir) => {
			const current = await inspectWorkspace(workspace.path);
			if (!authorized(workspace)) throw new Error("Docker preflight superseded");
			if (
				!current ||
				current.source !== workspace.source ||
				current.dev !== workspace.dev ||
				current.ino !== workspace.ino
			) {
				verified.delete(workspace.path);
				throw new Error("Docker workspace changed since preflight");
			}
			let res: DockerExecResponse;
			try {
				res = await execDocker({
					args,
					env: minimalDockerEnv(dockerConfigDir),
					signal: combinedSignal,
					input: params.input,
					maxOutputBytes: params.maxBytes,
				});
			} catch (error) {
				const stderr = sanitizeBoundedText(error instanceof Error ? error.message : String(error), 240);
				res = { code: null, stdout: "", stderr, aborted: false, truncated: false };
			}
			const timedOut = deadline.aborted;
			const aborted = (res.aborted || Boolean(params.signal?.aborted)) && !timedOut;
			if (timedOut || aborted || res.truncated || res.code === null) {
				// Cleanup is best effort, not rollback. Block subsequent tools and integration retries.
				if (verified.get(workspace.path) === workspace) verified.delete(workspace.path);
				await forceRemoveContainer(dockerConfigDir, containerName);
			}
			return { ...res, timedOut, aborted };
		});
	}

	async function runFsHelper<T>(
		workspace: Workspace,
		payload: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<T> {
		const res = await runContainer({
			workspace,
			entrypoint: "node",
			entrypointArgs: ["--input-type=commonjs", "-e", CONTAINER_FS_HELPER],
			timeoutMs: fsTimeoutMs,
			maxBytes: maxFileBytes * 2 + 64 * 1024,
			signal,
			input: JSON.stringify({ ...payload, maxFileBytes }),
		});
		if (res.aborted) {
			throw new Error("Operation aborted");
		}
		if (res.timedOut) {
			throw new Error(`Sandboxed filesystem helper timed out after ${Math.ceil(fsTimeoutMs / 1000)}s`);
		}
		if (res.truncated) {
			throw new Error("Sandboxed filesystem helper output exceeded limit");
		}
		if (res.code === null) throw new Error("Sandboxed filesystem helper interrupted without an exit code");
		return parseHelperResponse<T>(res.stdout, res.stderr, res.code);
	}

	async function check(workspacePath: string, ctx: ExtensionContext): Promise<SandboxCheckResult> {
		if (provisioning.has(workspacePath)) return { ok: false, reason: "Docker provisioning already in progress" };
		verified.delete(workspacePath);
		const attempt = Symbol();
		pending.set(workspacePath, attempt);
		try {
			return await preflight(workspacePath, ctx, attempt);
		} finally {
			if (pending.get(workspacePath) === attempt) pending.delete(workspacePath);
		}
	}

	async function preflight(
		workspacePath: string,
		ctx: ExtensionContext,
		attempt: symbol,
	): Promise<SandboxCheckResult> {
		if (!isValidDockerImageRef(configuredImage)) {
			return {
				ok: false,
				reason: `invalid trusted local Docker image "${sanitizeBoundedText(configuredImage, 80)}"`,
			};
		}
		if (
			!isValidMountPath(workspacePath) ||
			isPathInsideWorkspace(workspacePath, ctx.cwd) ||
			isPathInsideWorkspace(resolve(ctx.cwd), workspacePath)
		) {
			return { ok: false, reason: "isolated workspace path is invalid for Docker mount" };
		}
		const workspace = await inspectWorkspace(workspacePath);
		if (!workspace || !isValidMountPath(workspace.source)) {
			return { ok: false, reason: "expected an isolated checkout directory directly under the temporary directory" };
		}
		if (ctx.signal?.aborted) {
			return { ok: false, reason: "aborted before Docker preflight" };
		}

		const inspectSignal = ctx.signal
			? AbortSignal.any([ctx.signal, AbortSignal.timeout(fsTimeoutMs)])
			: AbortSignal.timeout(fsTimeoutMs);

		try {
			const res = await withIsolatedDockerConfig((dockerConfigDir) =>
				execDocker({
					args: ["image", "inspect", "--format", IMAGE_FORMAT, configuredImage],
					env: minimalDockerEnv(dockerConfigDir),
					signal: inspectSignal,
					maxOutputBytes: 16 * 1024,
				}),
			);
			const inspected = res.stdout.trim();
			const provision = inspected.startsWith("deps:");
			const id = provision ? inspected.slice(5) : inspected;
			if (id === "volumes") return { ok: false, reason: "Docker image declares additional volume mounts" };
			if (
				res.code !== 0 ||
				res.aborted ||
				res.truncated ||
				inspectSignal.aborted ||
				!DOCKER_SHA_RE.test(id) ||
				(DOCKER_SHA_RE.test(configuredImage) && id !== configuredImage)
			) {
				const detail = sanitizeBoundedText(res.stderr || res.stdout, 160);
				return {
					ok: false,
					reason: `local Docker image "${configuredImage}" is unavailable (no pull allowed)${detail ? `: ${detail}` : ""}`,
				};
			}
			if (pending.get(workspacePath) !== attempt) return { ok: false, reason: "Docker preflight superseded" };
			const grant = { ...workspace, path: workspacePath, image: id };
			if (provision) {
				provisioning.add(workspacePath);
				try {
					const copy = await runContainer({
						workspace: grant,
						preflightAttempt: attempt,
						entrypoint: "node",
						entrypointArgs: ["--input-type=commonjs", "-e", PROVISION_DEPENDENCIES],
						timeoutMs: commandTimeoutMs,
						maxBytes: 16 * 1024,
						signal: ctx.signal,
					});
					if (copy.code !== 0 || copy.aborted || copy.timedOut || copy.truncated || ctx.signal?.aborted) {
						return {
							ok: false,
							reason: `Docker dependency provisioning failed: ${sanitizeBoundedText(copy.stderr, 160) || "interrupted"}`,
						};
					}
				} finally {
					provisioning.delete(workspacePath);
				}
			}
			if (verified.size >= MAX_VERIFIED_WORKSPACES) {
				const oldest = verified.keys().next();
				if (!oldest.done) verified.delete(oldest.value);
			}
			verified.set(workspacePath, grant);
			const shortId = id.slice(0, 19);
			return { ok: true, label: `docker (${configuredImage}, ${shortId}, network=none)` };
		} catch (error) {
			const detail = sanitizeBoundedText(error instanceof Error ? error.message : String(error), 160);
			return { ok: false, reason: `Docker daemon unavailable${detail ? `: ${detail}` : ""}` };
		}
	}

	async function runCommand(
		command: string,
		workspace: Workspace | undefined,
		signal?: AbortSignal,
		timeoutMs = commandTimeoutMs,
	): Promise<SandboxCommandResult & { truncated?: boolean; interrupted?: boolean }> {
		try {
			const res = await runContainer({
				workspace,
				entrypoint: "sh",
				entrypointArgs: ["-c", command],
				timeoutMs,
				maxBytes: maxOutputBytes,
				signal,
			});
			const combined = [res.stdout, res.stderr].filter(Boolean).join(res.stdout && res.stderr ? "\n" : "");
			const interrupted = (code: number, status: string) => ({
				code,
				interrupted: true,
				truncated: res.truncated,
				output: `${combined}${combined ? "\n" : ""}${status}`,
			});
			if (res.timedOut) return interrupted(124, `Command timed out after ${timeoutMs / 1000} seconds`);
			if (res.aborted) return interrupted(130, "Command aborted");
			if (res.truncated) return interrupted(1, `Command interrupted: output exceeded ${maxOutputBytes} byte cap`);
			if (res.code === null) return interrupted(1, "Command terminated without an exit code");
			return { code: res.code, output: combined };
		} catch (error) {
			return {
				code: 1,
				output: sanitizeBoundedText(error instanceof Error ? error.message : String(error), 240) || "docker error",
			};
		}
	}

	function createTools(workspacePath: string): readonly ToolDefinition[] {
		// Capture this grant, not just the path: rechecking a checkout must not reauthorize old tools.
		const workspace = verified.get(workspacePath);
		if (!workspace) throw new Error("Docker workspace not verified via check()");
		const read = createReadToolDefinition(workspacePath);
		const reader = defineTool({
			...toolMetadata(read),
			outputSchema: read.outputSchema,
			async execute(id, input, signal, update, ctx) {
				// Keep the SDK's text selection and continuation notices, with per-call cancellation.
				const tool = createReadToolDefinition(workspacePath, {
					operations: {
						async access(path) {
							await runFsHelper(workspace, { op: "access", path: toContainerPath(path, workspacePath) }, signal);
						},
						async readFile(path) {
							const data = await runFsHelper<{ base64: string }>(
								workspace,
								{ op: "read", path: toContainerPath(path, workspacePath) },
								signal,
							);
							return Buffer.from(data.base64, "base64");
						},
					},
				});
				return tool.execute(id, input, signal, update, ctx);
			},
		});

		// The SDK shell persists truncated output on the host. Use its schema, not its accumulator.
		const bash = createBashToolDefinition(workspacePath, { exposeSessionEnvironment: false });
		const shell = defineTool({
			...toolMetadata(bash),
			outputSchema: bash.outputSchema,
			description: "Run a shell command in the isolated Docker workspace. Output is bounded and not saved.",
			async execute(_id, { command, timeout }, signal) {
				if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0))
					throw new Error("Invalid timeout");
				const ms = timeout === undefined ? commandTimeoutMs : Math.min(commandTimeoutMs, Math.ceil(timeout * 1000));
				const start = performance.now();
				const result = await runCommand(command, workspace, signal, ms);
				const tail = truncateTail(result.output);
				const text =
					(tail.truncated ? "[output truncated]\n" : "") +
					(tail.content || "(no output)") +
					// shellInterrupted reads the last line; synthetic failure codes are not shell exits.
					(result.code && !result.interrupted ? `\nCommand exited with code ${result.code}` : "");
				return {
					content: [{ type: "text", text }],
					details: undefined,
					isError: result.code !== 0,
					structuredContent: {
						output: tail.content,
						truncated: tail.truncated || Boolean(result.truncated),
						exit_code: result.code,
						wall_time_seconds: (performance.now() - start) / 1000,
					},
				};
			},
		});

		// SDK mutation queues realpath model-supplied paths on the host even with custom operations.
		const write = createWriteToolDefinition(workspacePath);
		const edit = createEditToolDefinition(workspacePath);
		const writer = defineTool({
			...toolMetadata(write),
			executionMode: "sequential",
			async execute(_id, { path, content }, signal) {
				const bytes = Buffer.byteLength(content);
				if (bytes > maxFileBytes) throw new Error("Write exceeds sandbox size limit");
				await runFsHelper(workspace, { op: "write", path: toContainerPath(path, workspacePath), content }, signal);
				return {
					content: [{ type: "text", text: `Successfully wrote ${bytes} bytes to ${path}` }],
					details: undefined,
				};
			},
		});
		const editor = defineTool({
			...toolMetadata(edit),
			executionMode: "sequential",
			async execute(_id, { path, edits }, signal) {
				if (!edits.length || edits.length > 256) throw new Error("Expected 1 to 256 edits");
				let bytes = 0;
				for (const { oldText, newText } of edits) {
					bytes += Buffer.byteLength(oldText) + Buffer.byteLength(newText);
					if (bytes > 2 * maxFileBytes) throw new Error("Edit exceeds sandbox size limit");
				}
				await runFsHelper(workspace, { op: "edit", path: toContainerPath(path, workspacePath), edits }, signal);
				return {
					content: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${path}.` }],
					details: undefined,
				};
			},
		});

		// List and search in one container per call, never a Docker process per entry.
		const ls = defineTool({
			...toolMetadata(createLsToolDefinition(workspacePath)),
			async execute(_id, { path, limit }, signal) {
				return list(workspace, { op: "ls", path, limit: clampPositiveInt(limit, 500, 1, 2000) }, signal);
			},
		});
		const find = defineTool({
			...toolMetadata(createFindToolDefinition(workspacePath)),
			promptSnippet: "Find workspace files by glob pattern",
			description: "Find files by glob inside the isolated workspace, skipping .git, node_modules and symlinks.",
			async execute(_id, { path, pattern, limit }, signal) {
				return list(
					workspace,
					{ op: "find", path, pattern, limit: clampPositiveInt(limit, 1000, 1, 2000) },
					signal,
				);
			},
		});
		const grep = defineTool({
			...toolMetadata(createGrepToolDefinition(workspacePath)),
			promptSnippet: "Search workspace file contents",
			description: "Search file contents inside the isolated workspace, skipping .git, node_modules and symlinks.",
			async execute(_id, { path, pattern, glob, ignoreCase, literal, context, limit }, signal) {
				return list(
					workspace,
					{
						op: "grep",
						path,
						pattern,
						glob,
						ignoreCase,
						literal,
						context: clampPositiveInt(context, 0, 0, 10),
						limit: clampPositiveInt(limit, 100, 1, 500),
					},
					signal,
				);
			},
		});
		return [shell, reader, writer, editor, ls, find, grep];
	}

	async function list(
		workspace: Workspace,
		request: { path?: string; limit: number } & (
			| { op: "ls" }
			| { op: "find"; pattern: string }
			| ({ op: "grep" } & GrepToolInput)
		),
		signal?: AbortSignal,
	) {
		const path = toContainerPath(request.path || ".", workspace.path);
		const res = await runFsHelper<{ lines: string[]; limitReached: boolean }>(
			workspace,
			{ ...request, path },
			signal,
		);
		const output = truncateHead(res.lines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
		const notices: string[] = [];
		if (res.limitReached) notices.push(`${request.limit} results limit reached`);
		if (output.truncated) notices.push(`${DEFAULT_MAX_BYTES / 1024}KB limit reached`);
		const empty = request.op === "ls" ? "(empty directory)" : "No matches found";
		const text = notices.length ? `${output.content}\n\n[${notices.join(". ")}]` : output.content || empty;
		return { content: [{ type: "text" as const, text }], details: undefined };
	}

	return {
		check,
		runCommand: (command, path, signal) => runCommand(command, verified.get(path), signal),
		createTools,
	};
}

// Only share schemas and prompt metadata. SDK renderers (notably edit previews) may access host files.
function toolMetadata<P extends TSchema, D, S>(tool: ToolDefinition<P, D, S>) {
	const {
		name,
		label,
		description,
		parameters,
		constrainedSampling,
		prepareArguments,
		promptSnippet,
		promptGuidelines,
	} = tool;
	return {
		name,
		label,
		description,
		parameters,
		constrainedSampling,
		prepareArguments,
		promptSnippet,
		promptGuidelines,
	};
}

function parseHelperResponse<T>(stdout: string, stderr: string, code: number): T {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		const detail = sanitizeBoundedText(stderr || stdout, 200);
		throw new Error(`Sandboxed filesystem helper failed (exit ${code})${detail ? `: ${detail}` : ""}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("Invalid response from sandboxed filesystem helper");
	}
	const rec = parsed as Record<string, unknown>;
	if (rec.ok === false) {
		const message = typeof rec.error === "string" ? rec.error : "Filesystem operation failed";
		const err = new Error(message) as Error & { code?: string };
		if (typeof rec.code === "string") err.code = rec.code;
		throw err;
	}
	if (code !== 0 || rec.ok !== true) {
		throw new Error("Malformed response from sandboxed filesystem helper");
	}
	return rec.data as T;
}

function execDockerProcess(request: DockerExecRequest): Promise<DockerExecResponse> {
	return new Promise((resolvePromise, rejectPromise) => {
		if (request.signal.aborted) {
			resolvePromise({ code: null, stdout: "", stderr: "", truncated: false, aborted: true });
			return;
		}
		const child = spawn("docker", [...request.args], {
			env: request.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let totalBytes = 0;
		let truncated = false;
		let aborted = false;

		const killChild = () => {
			try {
				child.kill("SIGKILL");
			} catch {
				// Process may already have exited.
			}
		};

		const onAbort = () => {
			aborted = true;
			killChild();
		};
		request.signal.addEventListener("abort", onAbort, { once: true });

		const handleChunk = (target: Buffer[], chunk: Buffer) => {
			if (truncated || aborted) return;
			const remaining = request.maxOutputBytes - totalBytes;
			if (remaining <= 0) {
				truncated = true;
				killChild();
				return;
			}
			if (chunk.length > remaining) {
				const slice = chunk.subarray(0, remaining);
				target.push(slice);
				request.onData?.(slice);
				totalBytes = request.maxOutputBytes;
				truncated = true;
				killChild();
				return;
			}
			target.push(chunk);
			request.onData?.(chunk);
			totalBytes += chunk.length;
		};

		child.on("error", (error) => {
			request.signal.removeEventListener("abort", onAbort);
			rejectPromise(error);
		});
		child.stdin.on("error", () => {});
		child.stdout.on("data", (chunk: Buffer) => handleChunk(stdoutChunks, chunk));
		child.stderr.on("data", (chunk: Buffer) => handleChunk(stderrChunks, chunk));
		child.on("close", (code) => {
			request.signal.removeEventListener("abort", onAbort);
			resolvePromise({
				code,
				stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
				stderr: Buffer.concat(stderrChunks).toString("utf-8"),
				truncated,
				aborted,
			});
		});

		if (request.input !== undefined) {
			child.stdin.end(request.input, "utf-8");
		} else {
			child.stdin.end();
		}
	});
}

function defaultContainerUser(): string | undefined {
	if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return undefined;
	const uid = process.getuid();
	const gid = process.getgid();
	return uid > 0 && gid >= 0 ? `${uid}:${gid}` : undefined;
}

function isValidMountPath(path: string): boolean {
	return (
		isAbsolute(path) &&
		resolve(path) === path &&
		dirname(path) !== path &&
		path.trim() === path &&
		!/[\0,"\r\n]/.test(path)
	);
}

function clampPositiveInt(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.floor(value)));
}

// Reserve a fresh destination exclusively: never merge into checkout contents or follow a tracked symlink.
const PROVISION_DEPENDENCIES = `
const fs = require('node:fs');
const path = require('node:path');
const source = '/opt/lyra/node_modules';
const target = '/workspace/node_modules';
if (fs.realpathSync(source) !== source || !fs.lstatSync(source).isDirectory()) throw new Error('Invalid dependency source');
fs.mkdirSync(target);
const options = {
  recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true,
  filter(file) {
    const stat = fs.lstatSync(file);
    if (stat.isFile() || stat.isDirectory()) return true;
    if (stat.isSymbolicLink()) {
      const link = fs.readlinkSync(file);
      if (!path.isAbsolute(link) && path.resolve(path.dirname(file), link).startsWith(source + '/') &&
          fs.realpathSync(file).startsWith(source + '/')) return true;
    }
    throw new Error('Unsafe dependency entry: ' + file);
  }
};
for (const name of fs.readdirSync(source)) {
  fs.cpSync(path.join(source, name), path.join(target, name), options);
}
`;

// Fixed CommonJS helper executed inside the container via `node --input-type=commonjs -e`.
// Receives JSON payload on stdin; never interpolates untrusted input into code.
const CONTAINER_FS_HELPER = `
const fs = require('node:fs');
const path = require('node:path');
const ROOT = '/workspace';

function reply(obj) {
  process.stdout.write(JSON.stringify(obj));
}

function fail(err) {
  const code = err && typeof err.code === 'string' ? err.code : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  reply({ ok: false, error: msg, ...(code ? { code } : {}) });
  process.exit(0);
}

function resolveContained(targetPath, allowMissing) {
  if (typeof targetPath !== 'string' || targetPath.includes('\\0')) {
    throw new Error('Invalid container path');
  }
  const abs = path.posix.resolve(ROOT, targetPath);
  if (abs !== ROOT && !abs.startsWith(ROOT + '/')) {
    throw new Error('Path escapes /workspace');
  }
  const realRoot = fs.realpathSync(ROOT);
  if (fs.lstatSync(abs, { throwIfNoEntry: false })) {
    const realTarget = fs.realpathSync(abs);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + '/')) {
      throw new Error('Symlink escapes /workspace');
    }
    return realTarget;
  }
  if (!allowMissing) {
    const e = new Error('ENOENT: no such file or directory: ' + targetPath);
    e.code = 'ENOENT';
    throw e;
  }
  let cur = path.posix.dirname(abs);
  while (!fs.lstatSync(cur, { throwIfNoEntry: false })) {
    const parent = path.posix.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const realAncestor = fs.realpathSync(cur);
  if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + '/')) {
    throw new Error('Parent escapes /workspace');
  }
  const rel = path.posix.relative(cur, abs);
  return path.posix.join(realAncestor, rel);
}

function applyEdits(target, edits, maxFileBytes) {
  const st = fs.statSync(target);
  if (!st.isFile() || st.size > maxFileBytes) throw new Error('Expected a regular file within the sandbox size limit');
  const original = fs.readFileSync(target, 'utf8');
  if (!edits.length) throw new Error('Expected at least one edit');
  const ranges = edits.map(({oldText, newText}) => {
    const start = original.indexOf(oldText);
    if (!oldText || start < 0 || start !== original.lastIndexOf(oldText)) throw new Error('Each oldText must match exactly once');
    return {start, end: start + oldText.length, newText};
  }).sort((a, b) => a.start - b.start);
  let offset = 0;
  let result = '';
  for (const {start, end, newText} of ranges) {
    if (start < offset) throw new Error('Overlapping edits');
    result += original.slice(offset, start) + newText;
    offset = end;
  }
  result += original.slice(offset);
  if (result === original) throw new Error('No changes made');
  return result;
}

function globToRegex(pattern) {
  const hasSlash = pattern.includes('/');
  let re = hasSlash ? '^' : '(?:^|/)';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*';
        i++;
        if (pattern[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('\\\\^$+?.()|[]{}'.includes(ch)) {
      re += '\\\\' + ch;
    } else {
      re += ch;
    }
  }
  return new RegExp(re + '$');
}

function walkFiles(baseDir, onEntry, maxEntries) {
  let count = 0;
  function visit(dir, relPrefix) {
    if (count >= maxEntries) return;
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (count >= maxEntries) return;
      if (item.name === '.git' || item.name === 'node_modules') continue;
      if (item.isSymbolicLink()) continue;
      const full = path.posix.join(dir, item.name);
      const rel = relPrefix ? relPrefix + '/' + item.name : item.name;
      if (item.isDirectory()) {
        visit(full, rel);
      } else if (item.isFile()) {
        if (onEntry(full, rel) === false) { count = maxEntries; return; }
        count++;
      }
    }
  }
  visit(baseDir, '');
}

function grep(req, maxFileBytes) {
  const target = resolveContained(req.path, false);
  const flags = req.ignoreCase ? 'i' : '';
  const rawPattern = String(req.pattern || '');
  const escaped = req.literal ? rawPattern.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&') : rawPattern;
  const re = new RegExp(escaped, flags);
  const globRe = req.glob ? globToRegex(String(req.glob)) : null;
  const limit = Math.max(1, Math.min(500, Number(req.limit || 100)));
  const context = Math.max(0, Math.min(10, Number(req.context || 0)));
  const lines = [];
  let matchCount = 0;
  let limitReached = false;
  function searchFile(fullPath, displayPath) {
    let st;
    try { st = fs.statSync(fullPath); } catch { return true; }
    if (!st.isFile() || st.size > maxFileBytes) return true;
    let buf;
    try { buf = fs.readFileSync(fullPath); } catch { return true; }
    if (buf.includes(0)) return true;
    const fileLines = buf.toString('utf8').split(/\\r?\\n/);
    for (let i = 0; i < fileLines.length; i++) {
      if (re.test(fileLines[i])) {
        matchCount++;
        const start = Math.max(0, i - context);
        const end = Math.min(fileLines.length - 1, i + context);
        for (let j = start; j <= end; j++) {
          const sep = j === i ? ':' : '-';
          lines.push(displayPath + sep + (j + 1) + sep + fileLines[j].slice(0, 500));
        }
        if (matchCount >= limit) {
          limitReached = true;
          return false;
        }
      }
    }
    return true;
  }
  const st = fs.statSync(target);
  if (st.isFile()) {
    searchFile(target, path.posix.basename(target));
  } else {
    walkFiles(target, (full, rel) => {
      if (globRe && !globRe.test(rel)) return true;
      return searchFile(full, rel);
    }, 50000);
  }
  reply({ ok: true, data: { lines, limitReached } });
}

try {
  const req = JSON.parse(fs.readFileSync(0, 'utf8'));
  const maxFileBytes = typeof req.maxFileBytes === 'number' ? req.maxFileBytes : 2097152;
  switch (req.op) {
    case 'access': {
      const target = resolveContained(req.path, false);
      fs.accessSync(target, fs.constants.R_OK);
      reply({ ok: true, data: { ok: true } });
      break;
    }
    case 'read': {
      const target = resolveContained(req.path, false);
      const st = fs.statSync(target);
      if (!st.isFile()) throw new Error('Not a regular file: ' + req.path);
      if (st.size > maxFileBytes) throw new Error('File exceeds sandbox size limit (' + maxFileBytes + ' bytes)');
      const buf = fs.readFileSync(target);
      reply({ ok: true, data: { base64: buf.toString('base64') } });
      break;
    }
    case 'edit':
    case 'write': {
      const target = resolveContained(req.path, req.op === 'write');
      const content = req.op === 'edit' ? applyEdits(target, req.edits, maxFileBytes) : req.content;
      if (Buffer.byteLength(content, 'utf8') > maxFileBytes) throw new Error('Write exceeds sandbox size limit');
      fs.mkdirSync(path.posix.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      reply({ ok: true, data: { ok: true } });
      break;
    }
    case 'ls': {
      const target = resolveContained(req.path, false);
      const entries = fs.readdirSync(target, { withFileTypes: true });
      entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      const lines = entries.slice(0, req.limit).map(item => item.name + (item.isDirectory() ? '/' : ''));
      reply({ ok: true, data: { lines, limitReached: entries.length > req.limit } });
      break;
    }
    case 'find': {
      const base = resolveContained(req.path, false);
      const matcher = globToRegex(String(req.pattern || '*'));
      if (!fs.statSync(base).isDirectory()) throw new Error('Not a directory');
      const lines = [];
      walkFiles(base, (_full, rel) => {
        if (matcher.test(rel)) lines.push(rel);
        return lines.length < req.limit;
      }, 50000);
      reply({ ok: true, data: { lines, limitReached: lines.length >= req.limit } });
      break;
    }
    case 'grep': {
      grep(req, maxFileBytes);
      break;
    }
    default:
      throw new Error('Unknown helper op: ' + String(req.op));
  }
} catch (err) {
  fail(err);
}
`;
