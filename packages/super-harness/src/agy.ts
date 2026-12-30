// Antigravity CLI boundary. No PATH search, shell, Pi credentials, transcript or native provider retries.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { evaluatePermissionGate, fitToolResult, screenToolResult } from "./guardrails.ts";
import { AGY_SUB_HARNESS } from "./presets.ts";
import { redactSecrets } from "./secrets.ts";
import { agyAttemptFor, DEFAULT_AGY_TIMEOUT_MS, formatAgyTimeout, validAgyTimeout } from "./specialists.ts";
import type { SubHarnessUsage } from "./types.ts";

export const AGY_NOTICE =
	"Antigravity may send the task and workspace data to an external service using its own login, incur charges, run commands and edit files. Lyra cannot police its internal tools. Sandbox requested, not guaranteed. Task visible in process arguments.";
export const AGY_MISSING =
	"No trusted agy executable found. Install the CLI separately or set LYRA_AGY_PATH to its absolute path outside the workspace.";

/** Inspect only known installation paths or an explicit operator selection. Never probe the CLI. */
export function findAgy(cwd: string): string | undefined {
	if (process.platform === "win32") return;
	const { homedir, uid } = userInfo();
	const configured = process.env.LYRA_AGY_PATH;
	const candidates =
		configured !== undefined
			? [configured]
			: [
					join(homedir, ".local/bin/agy"),
					join(homedir, ".antigravity/antigravity/bin/agy"),
					"/usr/local/bin/agy",
					"/opt/homebrew/bin/agy",
					"/usr/bin/agy",
				];
	for (const candidate of candidates) {
		const path = trustedExecutable(candidate, cwd, uid);
		if (path) return path;
	}
}

function trustedExecutable(candidate: string, cwd: string, uid: number): string | undefined {
	if (!isAbsolute(candidate) || resolve(candidate) !== candidate) return;
	try {
		const path = realpathSync.native(candidate);
		const root = realpathSync.native(cwd);
		if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(candidate + path + cwd + root)) return;
		const workspace = statSync(root);
		if (!workspace.isDirectory() || !statSync(path).isFile()) return;
		accessSync(path, constants.X_OK);
		// Check both the selected link and its target. Directory identity catches workspace aliases.
		const paths = new Set([candidate, path]);
		for (const file of paths) {
			for (let current = file; ; current = dirname(current)) {
				const stat = lstatSync(current);
				if (stat.uid !== uid && stat.uid !== 0) return;
				if (stat.isSymbolicLink()) {
					// Keep '..' until after inspection: alias/../bin can traverse a workspace link.
					const target = readlinkSync(current);
					paths.add(isAbsolute(target) ? target : `${realpathSync.native(dirname(current))}/${target}`);
					continue;
				}
				if (stat.dev === workspace.dev && stat.ino === workspace.ino) return;
				// Sticky system temp directories do not permit replacing another user's entries.
				if (stat.mode & 0o022 && !(stat.isDirectory() && stat.uid === 0 && stat.mode & 0o1000)) return;
				if (current === "/") break;
			}
		}
		return path;
	} catch {
		// Missing, inaccessible or broken links are not candidates.
		return;
	}
}

function clean(text: string): string {
	// Dropping whitespace can join words and hide credentials or instructions from the filters.
	return stripVTControlCharacters(text)
		.replace(/[\t\r\p{Zl}\p{Zp}]/gu, " ")
		.replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, "");
}

function redactAgySecrets(text: string): string {
	// The shared filter recognizes JWTs, but OAuth bearer tokens can also be opaque.
	return redactSecrets(text)
		.text.replace(/\b(Authorization:\s*Bearer\s+)[a-z0-9._~+/-]+=*/gi, "$1[REDACTED_SECRET:bearer]")
		.replace(/\b(Bearer\s+)[a-z0-9._~+/-]{16,}=*/gi, "$1[REDACTED_SECRET:bearer]");
}

export function checkAgyTask(task: string): string | undefined {
	if (!task.trim() || task.length > 4096 || task !== clean(task) || /^\s*-/.test(task)) {
		return "Provide an explicit AGY task (1-4096 characters, no flags or control characters).";
	}
	if (redactAgySecrets(task) !== task) return "Remove credentials from the AGY task.";
	return evaluatePermissionGate({ kind: "block_destructive" }, "bash", { command: task });
}

export type AgyReply =
	| { kind: "completed"; output: string; turns: number }
	| { kind: "failed"; error: string; turns?: number };

/** Kill the process group on cancellation or overflow, and keep the permit until the child closes. */
export async function runAgy(
	path: string,
	cwd: string,
	task: string,
	signal: AbortSignal,
	usage: SubHarnessUsage,
	standaloneTimeoutMs = DEFAULT_AGY_TIMEOUT_MS,
): Promise<AgyReply> {
	if (signal.aborted) return { kind: "failed", error: "AGY cancelled." };
	const attempt = agyAttemptFor(signal);
	const timeoutMs = attempt?.timeoutMs ?? standaloneTimeoutMs;
	if (!validAgyTimeout(timeoutMs)) {
		return { kind: "failed", error: "Invalid AGY timeout. Use whole seconds from 1s to 1h." };
	}
	const duration = formatAgyTimeout(timeoutMs);
	const blocked = checkAgyTask(task);
	if (blocked) return { kind: "failed", error: blocked };
	const startupError = "AGY could not start or communicate. Check the CLI installation.";
	let child: ChildProcessByStdio<null, Readable, Readable>;
	try {
		const { uid, homedir } = userInfo();
		if (process.platform === "win32" || trustedExecutable(path, cwd, uid) !== path) {
			return { kind: "failed", error: AGY_MISSING };
		}
		child = spawn(
			path,
			["-p", task, "--output-format", "json", "--print-timeout", duration, "--disable-slash-commands", "--sandbox"],
			{
				cwd,
				detached: true,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				env: { HOME: homedir, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
			},
		);
	} catch {
		return { kind: "failed", error: startupError };
	}
	if (attempt) attempt.state = "running";
	return new Promise((resolve) => {
		let error: string | undefined;
		const stop = (reason: string) => {
			if (error) return;
			error = reason;
			if (attempt) attempt.state = "stopping";
			if (child.pid) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
			}
			child.stdout.destroy();
			child.stderr.destroy();
		};
		const abort = () => stop("AGY cancelled.");
		const timeout = setTimeout(() => stop(`AGY timed out after ${duration}. Verify workspace effects.`), timeoutMs);
		signal.addEventListener("abort", abort, { once: true });
		const ioError = () => stop(startupError);
		child.on("error", ioError);
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let bytes = 0;
		for (const [stream, chunks] of [
			[child.stdout, stdout],
			[child.stderr, stderr],
		] as const) {
			stream.on("error", ioError);
			stream.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > 512 * 1024) stop("AGY output exceeded 512 KiB.");
				else chunks.push(chunk);
			});
		}
		child.once("close", (code) => {
			clearTimeout(timeout);
			signal.removeEventListener("abort", abort);
			if (error) return resolve({ kind: "failed", error });
			const warnings = clean(Buffer.concat(stderr).toString());
			const denied =
				/deni(?:ed|al)|not\s+(?:allowed|permitted|authorized)|reject|forbidden|blocked|requires?\s+(?:approval|permission)|(?:approval|permission)\s+required/i.test(
					warnings,
				) ||
				// Scan each line suffix once even if a long diagnostic repeats "permission".
				warnings
					.match(/permission.*/gi)
					?.some((line) => /fail|refus|skipp|declin/i.test(line));
			const failure = denied
				? "AGY reported a permission denial; verify workspace effects."
				: code !== 0
					? `AGY exited unsuccessfully (${code ?? "signal"}).`
					: undefined;
			try {
				const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(stdout));
				resolve(parseReply(JSON.parse(json), usage, failure));
			} catch {
				resolve({ kind: "failed", error: failure ?? "Invalid AGY JSON response." });
			}
		});
	});
}

function parseReply(value: unknown, usage: SubHarnessUsage, failure?: string): AgyReply {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
	const wire = value as Record<string, unknown>;
	const turns = count(wire.num_turns);
	if (wire.usage && typeof wire.usage === "object") {
		const data = wire.usage as Record<string, unknown>;
		usage.input = count(data.input_tokens ?? data.prompt_tokens ?? data.input);
		usage.output = count(data.output_tokens ?? data.completion_tokens ?? data.output);
		usage.cacheRead = count(data.cache_read_input_tokens);
		usage.cacheWrite = count(data.cache_creation_input_tokens);
		const sum = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		usage.totalTokens = Math.max(count(data.total_tokens), Math.min(sum, Number.MAX_SAFE_INTEGER));
	}
	const response = typeof wire.response === "string" ? clean(wire.response) : "";
	if (failure || wire.status !== "SUCCESS" || wire.error != null || !response.trim()) {
		return { kind: "failed", error: failure ?? "AGY did not return SUCCESS with a response.", turns };
	}
	const text = redactAgySecrets(response);
	const screened = screenToolResult(text, AGY_SUB_HARNESS.inputFirewall);
	if (screened.flagged) return { kind: "failed", error: "AGY response blocked by input firewall.", turns };
	return { kind: "completed", output: fitToolResult(text), turns };
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
