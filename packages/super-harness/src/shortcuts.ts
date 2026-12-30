// Grok-CLI-style interactive shortcuts and quick-reference modal for Lyra.
import { release } from "node:os";
import { type ExtensionAPI, type ExtensionContext, keyText } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// Windows and WSL reserve Alt+V for paste.
const voiceShortcut =
	process.platform === "darwin" ||
	(process.platform === "linux" &&
		!process.env.WSL_DISTRO_NAME &&
		!process.env.WSL_INTEROP &&
		!process.env.WSLENV &&
		!/microsoft|wsl/i.test(release()));

export interface LyraShortcutHooks {
	toggleVoice: (ctx: ExtensionContext) => void;
	cycleThinking: (ctx: ExtensionContext) => string;
	toggleDashboard: (ctx: ExtensionContext) => boolean;
	sessionSummary: (ctx: ExtensionContext) => string;
}

interface ShortcutGroup {
	title: string;
	rows: readonly [string, string][];
}

function buildShortcutGroups(): ShortcutGroup[] {
	return [
		{
			title: "Prompt & Modes",
			rows: [
				["SHIFT+TAB", "Cycle Lyra mode (auto / coding / research / reviewer)"],
				["ALT+T", "Cycle thinking effort level"],
				...(!voiceShortcut ? [] : [["ALT+V", "Start / stop dictation (Esc cancels)"] as [string, string]]),
				["TAB / →", "Accept inline LLM prompt suggestion"],
				[keyText("app.interrupt").toUpperCase(), "Cancel run / close overlay / exit bash"],
				["/", "Open grouped command menu (←→ category)"],
				["!", "Enter bash mode (Esc exits)"],
				["SHIFT+ENTER / CTRL+J", "Insert newline"],
			],
		},
		{
			title: "Models & View",
			rows: [
				[keyText("app.model.select").toUpperCase(), "Open model selector"],
				[keyText("app.model.cycleForward").toUpperCase(), "Cycle to next model"],
				[keyText("app.tools.expand").toUpperCase(), "Expand / collapse tool output"],
				[keyText("app.thinking.toggle").toUpperCase(), "Show / hide thinking blocks"],
				[keyText("app.message.copy").toUpperCase(), "Copy selection or last reply"],
			],
		},
		{
			title: "Lyra Controls",
			rows: [
				["F1 / ALT+K", "Open this shortcuts reference"],
				["ALT+R", "Toggle live agent dashboard"],
				["ALT+S", "Show session, context and budget snapshot"],
				["CTRL+C", "Clear prompt (double press exits)"],
				["CTRL+D", "Exit when prompt is empty"],
			],
		},
	];
}

/** Show the interactive shortcuts modal in TUI mode (or notify in non-TUI mode). */
export async function showShortcutsOverlay(ctx: ExtensionContext): Promise<void> {
	const groups = buildShortcutGroups();
	if (!ctx.hasUI || ctx.mode !== "tui") {
		const plain = groups
			.map((group) => `${group.title}\n${group.rows.map(([k, desc]) => `  ${k.padEnd(22)} ${desc}`).join("\n")}`)
			.join("\n\n");
		ctx.ui.notify(plain, "info");
		return;
	}

	await ctx.ui.custom<void>(
		(_tui, theme, kb, done) => ({
			capturesViewportInput: true,
			invalidate() {},
			handleInput(data) {
				if (
					kb.matches(data, "tui.select.cancel") ||
					kb.matches(data, "tui.select.confirm") ||
					matchesKey(data, "f1") ||
					matchesKey(data, "alt+k") ||
					data === "q"
				) {
					done(undefined);
				}
			},
			render(width) {
				const inner = Math.max(24, width);
				const lines: string[] = [];
				const title = "  LYRA SHORTCUTS";
				const right = "ESC / ENTER CLOSE  ";
				const gap = Math.max(1, inner - visibleWidth(title) - visibleWidth(right));
				lines.push(theme.fg("accent", title) + " ".repeat(gap) + theme.fg("dim", right));
				lines.push(theme.fg("dim", "─".repeat(inner)));

				for (const group of groups) {
					lines.push("");
					lines.push(theme.fg("muted", `  ${group.title.toUpperCase()}`));
					for (const [key, desc] of group.rows) {
						const col = key.padEnd(22);
						const row = `  ${theme.fg("accent", col)} ${theme.fg("text", desc)}`;
						lines.push(truncateToWidth(row, inner, "…"));
					}
				}

				lines.push("");
				lines.push(theme.fg("dim", "─".repeat(inner)));
				lines.push(truncateToWidth(theme.fg("dim", "  Run /hotkeys for full editable keybindings"), inner, "…"));
				return lines;
			},
		}),
		{ overlay: true },
	);
}

/** Register Grok-CLI-style shortcuts without conflicting with built-in Pi editor bindings. */
export function registerLyraShortcuts(pi: ExtensionAPI, hooks: LyraShortcutHooks): void {
	let open = false;
	const openHelp = async (ctx: ExtensionContext) => {
		if (open) return;
		open = true;
		try {
			await showShortcutsOverlay(ctx);
		} finally {
			open = false;
		}
	};

	if (voiceShortcut) {
		pi.registerShortcut("alt+v", { description: "Start or stop local dictation", handler: hooks.toggleVoice });
	}

	pi.registerShortcut("alt+t", {
		description: "Cycle thinking effort level",
		handler: (ctx) => {
			ctx.ui.notify(hooks.cycleThinking(ctx), "info");
		},
	});

	pi.registerShortcut("f1", {
		description: "Open Lyra shortcuts reference",
		handler: openHelp,
	});

	pi.registerShortcut("alt+k", {
		description: "Open Lyra shortcuts reference (laptop alias)",
		handler: openHelp,
	});

	pi.registerShortcut("alt+r", {
		description: "Toggle live agent dashboard",
		handler: (ctx) => {
			const shown = hooks.toggleDashboard(ctx);
			ctx.ui.notify(shown ? "Agent dashboard shown (Alt+R to hide)." : "Agent dashboard hidden.", "info");
		},
	});

	pi.registerShortcut("alt+s", {
		description: "Show session, context and budget snapshot",
		handler: (ctx) => {
			ctx.ui.notify(hooks.sessionSummary(ctx), "info");
		},
	});
}
