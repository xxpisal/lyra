// Local microphone capture and transcription. The caller owns the private directory until close() settles.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { isPathInsideWorkspace } from "./guardrails.ts";

type VoiceTool = { name: "rec" | "whisper-cli"; path: string };

/** Report unexpected recorder exits through onFailure; startup and stop errors reject their respective promises. */
export async function startVoice(
	directory: string,
	signal: AbortSignal,
	onFailure: (error: Error) => void,
): Promise<{ stop(): Promise<string>; close(): Promise<void> }> {
	checkCancellation(signal);
	if (process.platform === "win32") throw new Error("Local voice input requires POSIX process signals.");
	const model = process.env.LYRA_WHISPER_MODEL;
	if (!model || !isAbsolute(model) || !readableFile(model)) {
		throw new Error("Set LYRA_WHISPER_MODEL to an absolute path to a readable local whisper.cpp model.");
	}
	const language = process.env.LYRA_VOICE_LANGUAGE ?? "auto";
	if (language !== "auto" && language !== "en" && language !== "km") {
		throw new Error("Set LYRA_VOICE_LANGUAGE to auto, en or km.");
	}

	// Check both installations before opening the microphone.
	const rec = findTool("rec");
	const whisper = findTool("whisper-cli");
	const cwd = resolve(directory);
	const audio = join(cwd, "recording.wav");
	const output = join(cwd, "transcript");
	const controller = new AbortController();
	const cancelled = AbortSignal.any([signal, controller.signal]);
	// Bound capture independently of the parent, allowing five seconds for the UI timer to stop it first.
	const recorder = await launch(
		rec,
		["-q", "-c", "1", "-r", "16000", "-b", "16", "-e", "signed-integer", audio, "trim", "0", "125"],
		cwd,
		cancelled,
	);
	let result: Promise<string> | undefined;
	let failure: Error | undefined;
	void recorder.closed.then(() => {
		if (!result && !cancelled.aborted) {
			failure = new Error("SoX rec stopped unexpectedly. Check microphone access.");
			onFailure(failure);
		}
	});

	const transcribe = async (): Promise<string> => {
		if (failure) throw failure;
		await recorder.finish();
		if (!readableFile(audio)) throw new Error("SoX rec did not produce a recording.");
		const args = ["-m", model, "-l", language, "-otxt", "-of", output, "-f", audio];
		const transcription = await launch(whisper, args, cwd, cancelled);
		await transcription.finish();
		return readTranscript(`${output}.txt`);
	};

	return {
		stop() {
			result ??= transcribe();
			return result;
		},
		async close() {
			controller.abort();
			// stop() owns its error. Cleanup must also drain a stop in progress between children.
			await (result ?? recorder.closed).catch(() => {});
		},
	};
}

function readableFile(path: string): boolean {
	try {
		accessSync(path, constants.R_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function findTool(name: VoiceTool["name"]): VoiceTool {
	const cwd = process.cwd();
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!isAbsolute(dir)) continue;
		const candidate = join(dir, name);
		if (candidate.startsWith(cwd + sep) || isPathInsideWorkspace(dir, cwd)) continue;
		try {
			const path = realpathSync.native(candidate);
			if (isPathInsideWorkspace(path, cwd) || !statSync(path).isFile()) continue;
			accessSync(path, constants.X_OK);
			return { name, path };
		} catch {
			// Missing or inaccessible PATH entry.
		}
	}
	throw new Error(`Install ${name === "rec" ? "SoX rec" : "whisper.cpp whisper-cli"} on PATH outside the workspace.`);
}

function checkCancellation(signal: AbortSignal): void {
	if (signal.aborted) throw new Error("Voice input cancelled.");
}

async function launch(tool: VoiceTool, args: string[], cwd: string, signal: AbortSignal) {
	checkCancellation(signal);
	const startupError = new Error(`Could not start ${tool.name}. Check the local installation.`);
	let child: ChildProcess;
	try {
		child = spawn(tool.path, args, {
			// SoX selects recording mode from argv[0], even when rec is a symlink to sox.
			argv0: tool.name,
			cwd,
			detached: true,
			shell: false,
			stdio: "ignore",
			env: { HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, PATH: "/usr/bin:/bin" },
		});
	} catch {
		throw startupError;
	}

	const killGroup = () => {
		if (!child.pid) return;
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			child.kill("SIGKILL");
		}
	};
	const closed = new Promise<boolean>((resolveClose) => {
		child.once("error", killGroup);
		child.once("close", (code, exitSignal) => {
			signal.removeEventListener("abort", killGroup);
			// A wrapper can exit before its helpers. Never leave them writing into the caller's directory.
			killGroup();
			resolveClose(code === 0 || (tool.name === "rec" && exitSignal === "SIGINT"));
		});
	});
	signal.addEventListener("abort", killGroup, { once: true });
	try {
		await once(child, "spawn");
		checkCancellation(signal);
	} catch {
		await closed;
		checkCancellation(signal);
		throw startupError;
	}

	return {
		closed,
		async finish() {
			checkCancellation(signal);
			// Let SoX finalize the WAV header before starting whisper.cpp.
			if (tool.name === "rec") child.kill("SIGINT");
			let timedOut = false;
			const timeout = setTimeout(
				() => {
					timedOut = true;
					killGroup();
				},
				tool.name === "rec" ? 3000 : 120_000,
			);
			const success = await closed;
			clearTimeout(timeout);
			checkCancellation(signal);
			if (timedOut) throw new Error(`${tool.name} timed out.`);
			if (!success) throw new Error(`${tool.name} failed.`);
		},
	};
}

function readTranscript(path: string): string {
	try {
		const file = lstatSync(path);
		if (file.isFile() && file.size <= 512 * 1024) {
			return stripVTControlCharacters(readFileSync(path, "utf8"))
				.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
				.trim();
		}
	} catch {
		// Do not expose private paths or child diagnostics.
	}
	throw new Error("whisper-cli did not produce a readable transcript.");
}
