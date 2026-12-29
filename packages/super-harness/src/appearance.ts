// Lyra's user-wide display preferences. Pi owns theme selection and persistence.
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

// First choice is the default. The same lists validate both disk and command input.
const choices = {
	icons: ["auto", "nerd", "unicode", "off"],
	motion: ["normal", "reduced", "off"],
	density: ["compact", "comfortable"],
	welcome: ["signature", "minimal", "off"],
	timestamps: [false, true],
	transparent: [true, false],
} as const;

type Setting = keyof typeof choices;
type Appearance = { readonly [K in Setting]: (typeof choices)[K][number] };

const settings = Object.keys(choices) as Setting[];
const defaults = Object.freeze(Object.fromEntries(settings.map((key) => [key, choices[key][0]]))) as Appearance;
let current = defaults;

/** Return the last loaded or successfully saved preferences without doing I/O. */
export function getAppearance(): Appearance {
	return current;
}

/** Load user preferences and register the interactive /appearance command. */
export function registerAppearance(pi: ExtensionAPI, agentDir = getAgentDir()): void {
	const dir = resolve(agentDir);
	const path = join(dir, "lyra-appearance.json");
	try {
		current = load(dir, path);
	} catch {
		// A bad file must not prevent startup or be overwritten on the next edit.
		current = defaults;
	}
	pi.registerCommand("appearance", {
		description: "Choose a theme or change Lyra display preferences",
		async handler(args, ctx) {
			const { ui } = ctx;
			if (!ctx.hasUI) return ui.notify("/appearance requires an interactive session.", "warning");
			const [field, ...rest] = args.trim().split(/\s+/);
			const rows = ["Theme", ...settings.map((key) => `${key}: ${display(current[key])}`)];
			const selection = field || (await ui.select("Lyra appearance", rows));
			if (!selection) return;
			const name = selection.split(":")[0].toLowerCase();
			const input = rest.join(" ");
			if (name === "theme") {
				const themes = ui.getAllThemes().map(({ name }) => name);
				const theme = input || (await ui.select("Theme", themes));
				if (!theme) return;
				if (!themes.includes(theme)) return ui.notify("Unknown theme.", "error");
				if (!(await ui.confirm("Save theme?", `Use ${theme} as your Pi theme?`))) return;
				const result = ui.setTheme(theme);
				if (!result.success) ui.notify(result.error ?? "Could not set theme.", "error");
				return;
			}
			const key = settings.find((key) => key === name);
			if (!key) return ui.notify("Run /appearance to choose a setting.", "error");
			const options = choices[key].map(display);
			const selected = input || (await ui.select(key, options));
			if (!selected) return;
			const value = choices[key][options.indexOf(selected)];
			if (value === undefined) return ui.notify(`Choose ${key}: ${options.join(", ")}.`, "error");
			if (!(await ui.confirm("Save Lyra appearance?", `Set ${key} to ${selected} for all projects?`))) return;
			try {
				current = save(dir, path, { [key]: value });
			} catch {
				return ui.notify("Cannot save lyra-appearance.json. Check the file, permissions and lock.", "error");
			}
			ui.notify(
				`Saved ${key}: ${selected}.${key === "transparent" ? " Reload Lyra to update execution backgrounds." : ""}`,
				"info",
			);
		},
	});
}

function display(value: string | boolean): string {
	return value === true ? "on" : value === false ? "off" : value;
}

function checkDirectory(dir: string): void {
	const entry = lstatSync(dir, { throwIfNoEntry: false });
	if (entry && !entry.isDirectory()) throw new Error("Unsafe agent directory");
}

function load(dir: string, path: string): Appearance {
	checkDirectory(dir);
	const entry = lstatSync(path, { throwIfNoEntry: false });
	if (!entry) return defaults;
	if (!entry.isFile() || entry.nlink !== 1 || entry.size > 16384) throw new Error("Unsafe appearance file");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = fstatSync(fd);
		if (opened.dev !== entry.dev || opened.ino !== entry.ino) throw new Error("Appearance file changed");
		const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
		if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid appearance");
		for (const [name, value] of Object.entries(data)) {
			const key = settings.find((key) => key === name);
			if (!key || !choices[key].some((choice) => choice === value)) throw new Error("Invalid preference");
		}
		return Object.freeze({ ...defaults, ...data });
	} finally {
		closeSync(fd);
	}
}

function save(dir: string, path: string, patch: Partial<Appearance>): Appearance {
	checkDirectory(dir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	// Lock only after confirmation, then merge with edits made by other sessions.
	const lock = `${path}.lock`;
	const fd = openSync(lock, "wx", 0o600);
	try {
		let next: Appearance;
		try {
			next = Object.freeze({ ...load(dir, path), ...patch });
			writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`);
		} finally {
			closeSync(fd);
		}
		renameSync(lock, path);
		return next;
	} catch (error) {
		unlinkSync(lock);
		throw error;
	}
}
