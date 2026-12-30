import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startVoice } from "../src/voice-backend.ts";

const recorder = `
process.once('SIGINT', () => {
  fs.writeFileSync(args.at(-4), 'finalized');
  process.exit(0);
});
fs.watch('.', () => {});
ready('rec');`;

const whisper = `
ready('whisper-cli');
if (fs.readFileSync(args.at(-1), 'utf8') !== 'finalized') process.exit(1);
fs.writeFileSync(args[args.indexOf('-of') + 1] + '.txt', '  សួស្តី\\n\\x1b[31mHello\\x1b[0m\\x00\\u202eworld\\t');`;

describe.skipIf(process.platform === "win32")("local voice backend", () => {
	let dir: string;
	let controller: AbortController;
	let voice: Awaited<ReturnType<typeof startVoice>> | undefined;
	const failure = vi.fn<(error: Error) => void>();

	function install(name: string, body: string) {
		writeFileSync(
			join(dir, name),
			`#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
function ready(name) {
  fs.writeFileSync(name + '.tmp', JSON.stringify(args));
  fs.renameSync(name + '.tmp', name + '.ready');
}
${body}`,
			{ mode: 0o700 },
		);
	}

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "lyra-voice-")));
		controller = new AbortController();
		failure.mockReset();
		vi.stubEnv("PATH", dir);
		vi.stubEnv("LYRA_WHISPER_MODEL", join(dir, "model.bin"));
		vi.stubEnv("LYRA_VOICE_LANGUAGE", undefined);
		writeFileSync(join(dir, "model.bin"), "fake");
		install("rec", recorder);
		install("whisper-cli", whisper);
	});

	afterEach(async () => {
		await voice?.close();
		voice = undefined;
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	// Spawn precedes Node installing its SIGINT handler. Watch before checking for the ready marker.
	async function waitForReady(name: string) {
		const marker = join(dir, `${name}.ready`);
		const events = watch(dir);
		const signal = AbortSignal.timeout(5000);
		try {
			while (!existsSync(marker)) await once(events, "change", { signal });
		} finally {
			events.close();
		}
	}

	async function record() {
		voice = await startVoice(dir, controller.signal, failure);
		await waitForReady("rec");
		return voice;
	}

	it.each([undefined, "km", "en"])(
		"finalizes audio and cleans mixed Khmer and English text (language %s)",
		async (language) => {
			vi.stubEnv("LYRA_VOICE_LANGUAGE", language);
			const session = await record();
			const stopped = session.stop();
			expect(session.stop()).toBe(stopped);
			await expect(stopped).resolves.toBe("សួស្តី Hello world");
			const audio = join(dir, "recording.wav");
			expect(JSON.parse(readFileSync(join(dir, "rec.ready"), "utf8"))).toEqual([
				"-q",
				"-c",
				"1",
				"-r",
				"16000",
				"-b",
				"16",
				"-e",
				"signed-integer",
				audio,
				"trim",
				"0",
				"125",
			]);
			expect(JSON.parse(readFileSync(join(dir, "whisper-cli.ready"), "utf8"))).toEqual([
				"-m",
				join(dir, "model.bin"),
				"-l",
				language ?? "auto",
				"-otxt",
				"-of",
				join(dir, "transcript"),
				"-f",
				audio,
			]);
			expect(failure).not.toHaveBeenCalled();
		},
	);

	it.each([
		["model.bin", /LYRA_WHISPER_MODEL/],
		["rec", /Install SoX rec/],
		["whisper-cli", /Install whisper.cpp whisper-cli/],
	] as const)("rejects missing %s before capture", async (file, message) => {
		rmSync(join(dir, file));
		await expect(startVoice(dir, controller.signal, failure)).rejects.toThrow(message);
		expect(existsSync(join(dir, "rec.ready"))).toBe(false);
	});

	it("rejects an unsupported language", async () => {
		vi.stubEnv("LYRA_VOICE_LANGUAGE", "fr");
		await expect(startVoice(dir, controller.signal, failure)).rejects.toThrow(/LYRA_VOICE_LANGUAGE/);
	});

	it.each([
		["rec", "process.once('SIGINT', () => process.exit(1)); fs.watch('.', () => {}); ready('rec');", /rec failed/],
		["whisper-cli", "process.exit(1);", /whisper-cli failed/],
		["whisper-cli", "process.exit(0);", /readable transcript/],
	] as const)("rejects stop on %s error: %s", async (tool, body, message) => {
		install(tool, body);
		const session = await record();
		await expect(session.stop()).rejects.toThrow(message);
		expect(failure).not.toHaveBeenCalled();
	});

	it("aborts capture without starting transcription or reporting an unexpected exit", async () => {
		const session = await record();
		controller.abort();
		await expect(session.stop()).rejects.toThrow(/cancelled/);
		await session.close();
		expect(existsSync(join(dir, "whisper-cli.ready"))).toBe(false);
		expect(failure).not.toHaveBeenCalled();
	});

	it("closes during transcription and drains the cancelled stop", async () => {
		install("whisper-cli", "fs.watch('.', () => {}); ready('whisper-cli');");
		const session = await record();
		const stopped = expect(session.stop()).rejects.toThrow(/cancelled/);
		await waitForReady("whisper-cli");
		await session.close();
		await stopped;
		expect(failure).not.toHaveBeenCalled();
	});

	it("reports an early recorder exit once and rejects stop with the same error", async () => {
		install("rec", "process.exit(0);");
		const reported = Promise.withResolvers<Error>();
		failure.mockImplementation(reported.resolve);
		voice = await startVoice(dir, controller.signal, failure);
		const error = await reported.promise;
		expect(error.message).toMatch(/rec stopped unexpectedly/);
		await expect(voice.stop()).rejects.toBe(error);
		expect(failure).toHaveBeenCalledTimes(1);
	}, 5000);
});
