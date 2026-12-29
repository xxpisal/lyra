// Exercise /appearance through the registered command with an isolated agent directory.
// vitest: isolated (registration changes the renderer's module-level preferences)
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { getAppearance, registerAppearance } from "../src/appearance.ts";

const defaults = {
	icons: "auto",
	motion: "normal",
	density: "compact",
	welcome: "signature",
	timestamps: false,
	transparent: true,
};

function setup() {
	const root = mkdtempSync(join(tmpdir(), "lyra-appearance-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, "agent");
	const path = join(dir, "lyra-appearance.json");
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const pi = { registerCommand } as unknown as ExtensionAPI;
	const ui = {
		select: vi.fn<ExtensionCommandContext["ui"]["select"]>(),
		confirm: vi.fn().mockResolvedValue(true),
		notify: vi.fn(),
		getAllThemes: () => [{ name: "lyra-monokai", path: undefined }],
		setTheme: vi.fn().mockReturnValue({ success: true }),
	};
	function reload() {
		registerAppearance(pi, dir);
		expect(registerCommand.mock.calls.at(-1)?.[0]).toBe("appearance");
	}
	reload();
	function run(args = "", hasUI = true) {
		const ctx = { hasUI, cwd: root, ui } as unknown as ExtensionCommandContext;
		return registerCommand.mock.calls.at(-1)![1].handler(args, ctx);
	}
	return { root, dir, path, ui, run, reload };
}

it("loads defaults without writing and saves all six preferences only in the agent directory", async () => {
	const { root, dir, path, ui, run, reload } = setup();
	expect(getAppearance()).toEqual(defaults);
	expect(readdirSync(root)).toEqual([]);
	ui.select.mockResolvedValueOnce("icons: auto").mockResolvedValueOnce("unicode");
	await run();
	for (const arg of ["motion reduced", "density comfortable", "welcome minimal", "timestamps on", "transparent off"]) {
		await run(arg);
	}
	expect(ui.confirm).toHaveBeenCalledTimes(6);
	const expected = {
		icons: "unicode",
		motion: "reduced",
		density: "comfortable",
		welcome: "minimal",
		timestamps: true,
		transparent: false,
	};
	expect(getAppearance()).toEqual(expected);
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(expected);
	expect(readdirSync(root)).toEqual(["agent"]);
	expect(readdirSync(dir)).toEqual(["lyra-appearance.json"]);
	if (process.platform !== "win32") expect(lstatSync(path).mode & 0o777).toBe(0o600);
	reload();
	expect(getAppearance()).toEqual(expected);
});

it("ignores project settings and never saves on cancellation, invalid input or headless calls", async () => {
	const { root, ui, run, reload } = setup();
	mkdirSync(join(root, ".pi"));
	writeFileSync(join(root, ".pi", "lyra-appearance.json"), '{"motion":"off"}');
	reload();
	await run();
	await run("icons unknown");
	await run("motion off", false);
	ui.confirm.mockResolvedValue(false);
	await run("icons nerd");
	expect(ui.confirm).toHaveBeenCalledTimes(1);
	expect(getAppearance()).toEqual(defaults);
	expect(readdirSync(root)).toEqual([".pi"]);
});

it("lets Pi persist only a confirmed available theme and reports native failures", async () => {
	const { root, ui, run } = setup();
	await run("theme unknown");
	ui.confirm.mockResolvedValueOnce(false);
	await run("theme lyra-monokai");
	expect(ui.setTheme).not.toHaveBeenCalled();
	ui.select.mockResolvedValueOnce("Theme").mockResolvedValueOnce("lyra-monokai");
	await run();
	expect(ui.setTheme).toHaveBeenCalledExactlyOnceWith("lyra-monokai");
	ui.setTheme.mockReturnValue({ success: false, error: "Unavailable" });
	await run("theme lyra-monokai");
	expect(ui.notify).toHaveBeenLastCalledWith("Unavailable", "error");
	expect(readdirSync(root)).toEqual([]);
});

it("merges a concurrent edit and leaves an existing lock alone", async () => {
	const { dir, path, ui, run } = setup();
	mkdirSync(dir);
	writeFileSync(path, '{"welcome":"off"}');
	await run("motion off");
	const saved = { ...defaults, welcome: "off", motion: "off" };
	expect(getAppearance()).toEqual(saved);
	writeFileSync(`${path}.lock`, "busy");
	await run("icons nerd");
	expect(ui.notify).toHaveBeenLastCalledWith(expect.any(String), "error");
	expect(getAppearance()).toEqual(saved);
	expect(readFileSync(`${path}.lock`, "utf8")).toBe("busy");
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(saved);
});

it.each(["{", "[]", '{"motion":"fast"}', '{"timestamps":"off"}', '{"unknown":1}'])(
	"preserves malformed preferences: %s",
	async (text) => {
		const { dir, path, ui, run, reload } = setup();
		mkdirSync(dir);
		writeFileSync(path, text);
		reload();
		await run("icons nerd");
		expect(ui.notify).toHaveBeenLastCalledWith(expect.any(String), "error");
		expect(getAppearance()).toEqual(defaults);
		expect(readFileSync(path, "utf8")).toBe(text);
		expect(readdirSync(dir)).toEqual(["lyra-appearance.json"]);
	},
);

it.skipIf(process.platform === "win32")("refuses to read or replace a symlink", async () => {
	const { root, dir, path, ui, run, reload } = setup();
	mkdirSync(dir);
	const target = join(root, "target");
	writeFileSync(target, '{"motion":"off"}');
	symlinkSync(target, path);
	reload();
	await run("icons nerd");
	expect(getAppearance()).toEqual(defaults);
	expect(ui.notify).toHaveBeenLastCalledWith(expect.any(String), "error");
	expect(lstatSync(path).isSymbolicLink()).toBe(true);
	expect(readFileSync(target, "utf8")).toBe('{"motion":"off"}');
});
