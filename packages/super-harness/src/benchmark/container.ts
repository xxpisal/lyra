// One full CLI trial on a trusted local Linux Docker daemon (default socket).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Arm, BenchmarkTask } from "./types.ts";

/** Supply a local, secret-free image with Node, pi and lyra on PATH, no VOLUME declarations,
 * and provider routing configured outside HOME. The dedicated internal network must expose
 * only a trusted, budget-enforcing provider proxy. Internal alone does not isolate peers or host services. */
export interface ContainerConfig {
	image: string;
	network: string;
	provider: string;
	model: string;
	thinking: string;
}

export type ContainerResult =
	| { kind: "ok"; files: Record<string, string> }
	| { kind: "invalid"; reason: "invalid file" | "oversized file" };

/** Raised when a failed or cancelled trial container could not be confirmed removed. */
export class ContainerCleanupError extends Error {}

const fileLimit = 4096;

/** Return untrusted text only. Neither fixture code nor CLI output is evaluated by the driver. */
export async function runContainer(
	{ image, network, provider, model, thinking }: ContainerConfig,
	arm: Arm,
	task: BenchmarkTask,
	signal: AbortSignal,
): Promise<ContainerResult> {
	signal.throwIfAborted();
	if (!/^sha256:[a-f0-9]{64}$/.test(image) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(network)) {
		throw new Error("Expected a local sha256 image ID and a named internal Docker network");
	}
	const names = Object.keys(task.files);
	if (!names.length || names.length > 16 || names.some((name) => !/^[\w-][\w.-]{0,79}$/.test(name))) {
		throw new Error("Expected flat benchmark filenames");
	}
	const prompt = task.prompt.replace(/ Run visible tests with test\.$/, "");
	const input = JSON.stringify({ arm, provider, model, thinking, prompt, files: task.files });
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
	// Docker otherwise injects proxy variables (possibly with credentials) from the user's config.
	const directory = await mkdtemp(join(tmpdir(), "benchmark-docker-"));
	try {
		const inspected = await docker(
			directory,
			["network", "inspect", "--format", "{{.Name}} {{.Internal}} {{.Id}}", network],
			deadline,
		);
		const [actual, internal, id, ...extra] = inspected.trim().split(" ");
		if (actual !== network || internal !== "true" || !/^[a-f0-9]{64}$/.test(id) || extra.length) {
			throw new Error("Expected an internal Docker network");
		}
		// Pin the inspected network rather than resolving its mutable name again.
		const name = `benchmark-${randomUUID()}`;
		try {
			const output = await docker(directory, runArgs(name, id, image), deadline, input);
			return readFiles(output, names);
		} catch (error) {
			// Killing the attached Docker client does not necessarily stop the container.
			await ensureRemoved(directory, name);
			throw error;
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

async function ensureRemoved(directory: string, name: string): Promise<void> {
	try {
		await docker(directory, ["rm", "--force", name], AbortSignal.timeout(5000));
		return;
	} catch {
		try {
			const remaining = await docker(
				directory,
				["ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.ID}}"],
				AbortSignal.timeout(5000),
			);
			if (!remaining.trim()) return;
		} catch {
			// Fall through to surface unverified cleanup.
		}
		throw new ContainerCleanupError(
			`Failed to verify removal of container ${name}; it may still be running. Run: docker rm --force ${name}`,
		);
	}
}

function runArgs(name: string, network: string, image: string): string[] {
	const tmpfs = "rw,noexec,nosuid,nodev,uid=10001,gid=10001,mode=0700";
	return [
		"run",
		"--rm",
		"--pull=never",
		"--interactive",
		"--name",
		name,
		"--network",
		network,
		"--user=10001:10001",
		"--read-only",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
		"--pids-limit=128",
		"--cpus=1",
		"--memory=1g",
		"--memory-swap=1g",
		"--ulimit=nofile=1024:1024",
		"--log-driver=none",
		"--no-healthcheck",
		"--workdir=/workspace",
		"--env=HOME=/home/trial",
		"--tmpfs",
		`/workspace:size=32m,${tmpfs}`,
		"--tmpfs",
		`/home/trial:size=32m,${tmpfs}`,
		"--tmpfs",
		`/tmp:size=32m,${tmpfs}`,
		"--entrypoint=node",
		image,
		"--input-type=commonjs",
		"-e",
		bootstrap,
	];
}

// Only fixed source goes into -e. Keep a second time limit inside Docker in case the client disconnects.
const bootstrap = `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { arm, provider, model, thinking, prompt, files } = JSON.parse(fs.readFileSync(0, 'utf8'));
for (const [name, text] of Object.entries(files)) fs.writeFileSync(name, text, { flag: 'wx' });
const cli = spawnSync(arm, ['--mode', 'text', '-p', '--no-session', '--provider', provider,
  '--model', model, '--thinking', thinking, prompt], { stdio: 'ignore', timeout: 120000, killSignal: 'SIGKILL' });
if (cli.status !== 0) process.exit(1);
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
let invalid = '';
for (const name of Object.keys(files)) {
  let fd;
  try {
    fd = fs.openSync(name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > ${fileLimit * 4}) { invalid = 'oversized file'; break; }
    const data = Buffer.alloc(stat.size);
    if (fs.readSync(fd, data) !== data.length) { invalid = 'invalid file'; break; }
    files[name] = new TextDecoder('utf-8', { fatal: true }).decode(data);
    if (files[name].length > ${fileLimit}) { invalid = 'oversized file'; break; }
  } catch {
    invalid = 'invalid file';
    break;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
process.stdout.write(JSON.stringify(invalid ? { kind: 'invalid', reason: invalid } : { kind: 'ok', files }));`;

function readFiles(output: string, names: string[]): ContainerResult {
	const invalid = new Error("Invalid benchmark container output");
	let parsed: unknown;
	try {
		parsed = JSON.parse(output);
	} catch {
		throw invalid;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length !== 2) {
		throw invalid;
	}
	const kind: unknown = Object.getOwnPropertyDescriptor(parsed, "kind")?.value;
	if (kind === "invalid") {
		const reason: unknown = Object.getOwnPropertyDescriptor(parsed, "reason")?.value;
		if (reason !== "invalid file" && reason !== "oversized file") throw invalid;
		return { kind: "invalid", reason };
	}
	if (kind !== "ok") throw invalid;
	const files: unknown = Object.getOwnPropertyDescriptor(parsed, "files")?.value;
	if (!files || typeof files !== "object" || Array.isArray(files) || Object.keys(files).length !== names.length)
		throw invalid;
	const result: [string, string][] = [];
	for (const name of names) {
		const text: unknown = Object.getOwnPropertyDescriptor(files, name)?.value;
		if (typeof text !== "string" || text.length > fileLimit) throw invalid;
		result.push([name, text]);
	}
	return { kind: "ok", files: Object.fromEntries(result) };
}

function docker(directory: string, args: string[], signal: AbortSignal, input?: string): Promise<string> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawn("docker", args, {
			env: { PATH: process.env.PATH, DOCKER_CONFIG: directory },
			stdio: ["pipe", "pipe", "ignore"],
		});
		const chunks: Buffer[] = [];
		let bytes = 0;
		let stopped = false;
		function stop() {
			stopped = true;
			child.kill("SIGKILL");
		}
		signal.addEventListener("abort", stop, { once: true });
		child.on("error", reject);
		child.stdin.on("error", stop);
		child.stdout.on("error", stop);
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > 512 * 1024) stop();
			else chunks.push(chunk);
		});
		child.on("close", (code) => {
			signal.removeEventListener("abort", stop);
			if (signal.aborted) return reject(signal.reason);
			if (code !== 0 || stopped) return reject(new Error(`Docker ${args[0]} failed`));
			try {
				resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
			} catch (error) {
				reject(error);
			}
		});
		child.stdin.end(input);
	});
}
