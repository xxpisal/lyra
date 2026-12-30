// One local dictation at a time; only the editor receives the result.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { startVoice } from "./voice-backend.ts";

const widget = "lyra-voice";
const maxSeconds = 120;

export function createVoice(start = startVoice) {
	let current: { stop: () => void; cancel: () => void; done: Promise<void> } | undefined;
	let dictated = false;

	function toggle(ctx: ExtensionContext): void {
		if (current) {
			current.stop();
			return;
		}
		const { ui } = ctx;
		if (!ctx.hasUI || ctx.mode !== "tui" || process.platform === "win32") {
			ui.notify("Voice input requires an interactive macOS or Linux terminal.", "warning");
			return;
		}
		if (/^[!/]/.test(ui.getEditorText().trimStart())) {
			ui.notify("Leave command or shell mode before dictating.", "warning");
			return;
		}
		const controller = new AbortController();
		const { signal } = controller;
		const stop = Promise.withResolvers<void>();
		const cancel = () => {
			controller.abort();
			stop.resolve();
		};
		const unsubscribe = ui.onTerminalInput((data) => {
			if (!getKeybindings().matches(data, "tui.select.cancel")) return;
			cancel();
			return { consume: true };
		});
		let timer: NodeJS.Timeout | undefined;
		let failure: Error | undefined;
		async function run() {
			let directory: string | undefined;
			let handle: Awaited<ReturnType<typeof start>> | undefined;
			try {
				ui.setWidget(widget, ["Starting local dictation…"]);
				directory = await mkdtemp(join(tmpdir(), "lyra-voice-"));
				if (signal.aborted) return;
				handle = await start(directory, signal, (error) => {
					failure = error;
					cancel();
				});
				if (signal.aborted) return;
				const started = Date.now();
				const tick = () => {
					const seconds = Math.floor((Date.now() - started) / 1000);
					if (seconds >= maxSeconds) return stop.resolve();
					try {
						ui.setWidget(widget, [`Recording ${seconds}s / ${maxSeconds}s · /voice stop · Esc cancel`]);
					} catch {
						cancel();
					}
				};
				tick();
				timer = setInterval(tick, 1000);
				await stop.promise;
				clearInterval(timer);
				if (signal.aborted) return;
				ui.setWidget(widget, ["Transcribing locally… · Esc cancel"]);
				const text = (await handle.stop()).trim();
				if (signal.aborted) return;
				if (!text) return ui.notify("No speech detected.", "info");
				const draft = ui.getEditorText();
				const next = draft + (draft && !/\s$/.test(draft) ? " " : "") + text;
				if (/^[!/]/.test(next.trimStart())) return ui.notify("Voice input cannot create commands.", "warning");
				dictated = true;
				ui.setEditorText(next);
			} catch (error) {
				if (!signal.aborted) ui.notify(error instanceof Error ? error.message : "Voice input failed.", "error");
			} finally {
				clearInterval(timer);
				controller.abort();
				try {
					try {
						unsubscribe();
						ui.setWidget(widget, undefined);
					} finally {
						await handle?.close();
					}
				} finally {
					if (directory) await rm(directory, { recursive: true, force: true });
				}
				if (failure) ui.notify(failure.message, "error");
			}
		}
		const done = run()
			.catch(() => ui.notify("Voice cleanup failed. Check temporary files.", "error"))
			.finally(() => {
				current = undefined;
			});
		current = { stop: stop.resolve, cancel, done };
	}

	return {
		toggle,
		// Don't send a dictated draft to the inline completion provider before submission.
		canSuggest: () => !dictated && !current,
		submitted() {
			dictated = false;
			current?.cancel();
		},
		async cancel() {
			current?.cancel();
			await current?.done;
		},
	};
}
