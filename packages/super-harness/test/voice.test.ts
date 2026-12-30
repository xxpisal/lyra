// Exercise dictation through terminal events without a microphone or transcription process.
import { existsSync, promises, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createVoice } from "../src/voice.ts";
import type { startVoice } from "../src/voice-backend.ts";

vi.mock("node:fs/promises", { spy: true });

function setup(draft = "") {
	const recording = Promise.withResolvers<void>();
	const transcribing = Promise.withResolvers<void>();
	const transcript = Promise.withResolvers<string>();
	const removed = Promise.withResolvers<void>();
	const stop = vi.fn(() => {
		transcribing.resolve();
		return transcript.promise;
	});
	const close = vi.fn(async () => {});
	const start = vi.fn<typeof startVoice>(async (directory) => {
		writeFileSync(join(directory, "recording.wav"), "audio");
		return { stop, close };
	});
	const voice = createVoice(start);
	const unsubscribe = vi.fn();
	const ui = {
		onTerminalInput: vi.fn<ExtensionContext["ui"]["onTerminalInput"]>(() => unsubscribe),
		getEditorText: vi.fn(() => draft),
		setEditorText: vi.fn(),
		notify: vi.fn(),
		setWidget: vi.fn((_key: string, lines?: string[]) => {
			if (lines?.[0].startsWith("Recording")) recording.resolve();
		}),
	};
	const sendUserMessage = vi.fn();
	const ctx = { mode: "tui", hasUI: true, ui, sendUserMessage } as unknown as ExtensionContext;
	const toggle = () => voice.toggle(ctx);

	// Observe real removal before checking the settled state.
	vi.mocked(rm).mockImplementationOnce(async (path, options) => {
		await promises.rm(path, options);
		removed.resolve();
	});
	onTestFinished(async () => {
		transcript.resolve("");
		await voice.cancel();
	});

	async function record() {
		toggle();
		await recording.promise;
	}

	function pressEscape() {
		const [input] = ui.onTerminalInput.mock.calls[0];
		expect(input("\x1b")).toEqual({ consume: true });
		expect(start.mock.calls[0][1].aborted).toBe(true);
	}

	async function finished() {
		await removed.promise;
		await setImmediate();
		expect(existsSync(start.mock.calls[0][0])).toBe(false);
		expect(unsubscribe).toHaveBeenCalledOnce();
		expect(ui.setWidget).toHaveBeenLastCalledWith("lyra-voice", undefined);
		expect(sendUserMessage).not.toHaveBeenCalled();
	}

	return {
		voice,
		ui,
		start,
		stop,
		close,
		toggle,
		record,
		pressEscape,
		transcribing: transcribing.promise,
		transcript,
		finished,
	};
}

describe.skipIf(process.platform === "win32")("createVoice", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.mocked(rm).mockReset();
	});

	it.each([
		["edited draft", "edited draft spoken words"],
		["edited draft\n", "edited draft\nspoken words"],
	])(
		"appends only to the latest editor draft %j and suppresses suggestions until submission",
		async (draft, expected) => {
			const session = setup("original");
			expect(session.voice.canSuggest()).toBe(true);
			await session.record();
			expect(session.voice.canSuggest()).toBe(false);
			session.toggle();
			await session.transcribing;
			expect(session.voice.canSuggest()).toBe(false);
			session.ui.getEditorText.mockReturnValue(draft);
			session.transcript.resolve("  spoken words\n");
			await session.finished();
			expect(session.ui.setEditorText).toHaveBeenCalledExactlyOnceWith(expected);
			expect(session.close).toHaveBeenCalledOnce();
			expect(session.voice.canSuggest()).toBe(false);
			await session.voice.cancel();
			expect(session.voice.canSuggest()).toBe(false);
			session.voice.submitted();
			expect(session.voice.canSuggest()).toBe(true);
		},
	);

	it.each(["recording", "transcription"])("consumes Esc during %s and ignores late speech", async (phase) => {
		const session = setup("draft");
		await session.record();
		if (phase === "transcription") {
			session.toggle();
			await session.transcribing;
		}
		session.pressEscape();
		session.transcript.resolve("late speech");
		await session.finished();
		expect(session.stop).toHaveBeenCalledTimes(phase === "recording" ? 0 : 1);
		expect(session.close).toHaveBeenCalledOnce();
		expect(session.ui.setEditorText).not.toHaveBeenCalled();
		expect(session.ui.notify).not.toHaveBeenCalled();
		expect(session.voice.canSuggest()).toBe(true);
	});

	it.each([" /help", "\t!ls"])("does not record over command %j", (draft) => {
		const session = setup(draft);
		session.toggle();
		expect(session.ui.notify).toHaveBeenCalledWith(expect.stringContaining("command or shell"), "warning");
		expect(session.ui.onTerminalInput).not.toHaveBeenCalled();
		expect(session.voice.canSuggest()).toBe(true);
	});

	it.each([
		[" \n", "No speech detected.", "info"],
		[" /help", "Voice input cannot create commands.", "warning"],
		[" !ls", "Voice input cannot create commands.", "warning"],
	])("leaves the editor unchanged for transcript %j", async (text, message, level) => {
		const session = setup();
		await session.record();
		session.toggle();
		session.transcript.resolve(text);
		await session.finished();
		expect(session.ui.notify).toHaveBeenCalledExactlyOnceWith(message, level);
		expect(session.ui.setEditorText).not.toHaveBeenCalled();
		expect(session.voice.canSuggest()).toBe(true);
	});

	it("releases the input handler and directory on startup failure", async () => {
		const session = setup();
		session.start.mockRejectedValueOnce(new Error("microphone unavailable"));
		session.toggle();
		await session.finished();
		expect(session.ui.notify).toHaveBeenCalledExactlyOnceWith("microphone unavailable", "error");
		expect(session.voice.canSuggest()).toBe(true);
	});

	it("removes audio even if closing the recorder fails", async () => {
		const session = setup();
		session.close.mockRejectedValueOnce(new Error("close failed"));
		await session.record();
		session.pressEscape();
		await session.finished();
		expect(session.ui.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("cleanup failed"), "error");
		expect(session.voice.canSuggest()).toBe(true);
	});

	it("stops once at the two-minute limit", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
		const session = setup();
		await session.record();
		await vi.advanceTimersByTimeAsync(119999);
		expect(session.stop).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(session.stop).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
		session.transcript.resolve("done");
		await session.finished();
		expect(session.ui.setEditorText).toHaveBeenCalledExactlyOnceWith("done");
	});
});
