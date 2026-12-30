import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters as plain } from "node:util";
import { CombinedAutocompleteProvider, Editor, SelectList, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { withLyraCommandMenu } from "../src/command-menu.ts";

const identity = (text: string) => text;
const theme = {
	selectedPrefix: identity,
	selectedText: (text: string) => `\x1b[36m${text}\x1b[39m`,
	description: (text: string) => `\x1b[90m${text}\x1b[39m`,
	scrollInfo: identity,
	noMatch: identity,
};
const base = new CombinedAutocompleteProvider(
	[
		{ name: "model", description: "Choose\na model", argumentHint: "[id]" },
		{ name: "skill:模型", description: "Run skill" },
		{ name: "models", description: "List models" },
	],
	process.cwd(),
	null,
);
const provider = withLyraCommandMenu(base);
const options = { signal: new AbortController().signal };

async function openEditorMenu() {
	const editor = new Editor(new TuiMainScreen(new VirtualTerminal()), { borderColor: identity, selectList: theme });
	editor.setAutocompleteProvider(provider);
	editor.handleInput("/");
	await setImmediate();
	return editor;
}

describe("Lyra command menu", () => {
	it("switches editor categories with cursor keys and inserts the selected command with Tab", async () => {
		const editor = await openEditorMenu();
		const menu = () => editor.render(80).map(plain).join("\n");
		expect(menu()).toContain("Models & Providers");
		expect(menu()).not.toContain("/models");
		editor.handleInput("\x1b[C");
		expect(menu()).toContain("Extensions");
		expect(menu()).toContain("› /skill:模型");
		editor.handleInput("\x1b[D");
		expect(menu()).toContain("› /model ");
		editor.handleInput("\x1b[C");
		editor.handleInput("\t");
		expect(editor.getText()).toBe("/skill:模型 ");
	});

	it("searches across categories when typing a prefix after switching editor categories", async () => {
		const editor = await openEditorMenu();
		editor.handleInput("\x1b[C");
		editor.handleInput("m");
		editor.handleInput("o");
		await setImmediate();
		const menu = editor.render(80).map(plain).join("\n");
		expect(menu).toContain("› /model ");
		expect(menu).toContain("  /models ");
		expect(menu).not.toContain("Category");
		expect(menu).not.toContain("/skill:");
	});

	it.each(["/", "/mo"])('styles "%s" without changing matches or insertion', async (input) => {
		const original = await base.getSuggestions([input], 0, input.length, options);
		const result = await provider.getSuggestions([input], 0, input.length, options);
		if (!result || !original) throw new Error("Expected commands");
		expect(result.prefix).toBe(original.prefix);
		expect(result.maxVisible).toBe(10);
		expect(result.items).toMatchObject(original.items);
		const list = new SelectList(result.items, result.maxVisible ?? 5, theme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 32,
		});
		const commandRows = (width: number) => list.render(width).filter((row) => plain(row).match(/^[› ] \//));
		const rows = commandRows(80);
		if (input === "/") {
			expect(rows).toHaveLength(1);
			expect(list.moveCategory(1)).toBe(true);
			rows.push(...commandRows(80));
			list.moveCategory(-1);
		} else {
			expect(list.moveCategory(1)).toBe(false);
			expect(list.render(80)).toEqual(rows);
		}
		expect(rows).toHaveLength(original.items.length);
		expect(rows[0]).toContain(theme.selectedText("› /model"));
		expect(rows[0]).toContain(theme.description("[id] — Select a model"));
		expect(rows.at(-1)).toContain(theme.description("List models"));
		const starts = rows.map((row) => visibleWidth(row.slice(0, row.indexOf("\x1b[90m"))));
		expect(new Set(starts).size).toBe(1);
		for (const width of [1, 8, 20, 35, 80]) {
			expect(list.render(width).every((row) => visibleWidth(row) <= width)).toBe(true);
		}
		expect(plain(commandRows(20)[0])).toBe("› /model");
		if (input === "/") list.moveCategory(1);
		else list.handleInput("\x1b[B");
		expect(commandRows(80)).toContainEqual(
			expect.stringContaining(theme.selectedText(`› /${original.items[1].label}`)),
		);
		const selected = list.getSelectedItem();
		if (!selected) throw new Error("Expected selection");
		expect(provider.applyCompletion([input], 0, input.length, selected, result.prefix).lines).toEqual([
			`/${original.items[1].value} `,
		]);
	});

	it("orders shuffled visible commands by category on bare / and hides feature-routed commands until typed", async () => {
		const groups = {
			Session: "new resume control session handoff name tree fork clone compact undo quit",
			"Models & Providers":
				"model thinking providers accounts fallback health usage budget scoped-models login logout",
			"Agents & Workflows":
				"go agy council workflow autopilot mission grill prd slice board tdd qa architect nightshift",
			Workspace: "attach changes pr",
			"Memory & Intelligence": "memory sync brain context learn",
			"Security & Recovery": "recovery guardrails permissions trust",
			"Settings & Utilities": "settings hotkeys reload copy export import share changelog bug",
		};
		const expected = Object.entries(groups).flatMap(([group, names]) =>
			names.split(" ").map((value) => ({ group, value })),
		);
		const hidden = ["swarm", "phased", "xray", "friction", "benchmark", "pstack", "high-trust"];
		const names = [...expected.map((item) => item.value), ...hidden];
		const shuffled = [...names.filter((_, i) => i % 2 === 1), ...names.filter((_, i) => i % 2 === 0).reverse()];
		const items = shuffled.map((value) => ({ value, label: value, description: "Original description" }));
		const wrapped = withLyraCommandMenu({
			...provider,
			getSuggestions: vi.fn().mockResolvedValue({ prefix: "/", items }),
		});
		const result = await wrapped.getSuggestions(["/"], 0, 1, options);
		if (!result) throw new Error("Expected commands");
		expect(result.items).toMatchObject(expected);
		for (const h of hidden) {
			expect(result.items.some((item) => item.value === h)).toBe(false);
		}

		// Typing a prefix still surfaces hidden feature-routed commands for direct invocation.
		const typedWrapped = withLyraCommandMenu({
			...provider,
			getSuggestions: vi.fn().mockResolvedValue({
				prefix: "/xr",
				items: [{ value: "xray", label: "xray", description: "raw" }],
			}),
		});
		const typedResult = await typedWrapped.getSuggestions(["/xr"], 0, 3, options);
		expect(typedResult?.items.map((item) => item.value)).toEqual(["xray"]);

		expect(items.map((item) => item.value)).toEqual(shuffled);
		const list = new SelectList(result.items, result.maxVisible ?? 5, theme);
		expect(list.render(80)[1]).toContain(theme.description("Start a new session"));
		for (const [index, [group, actions]] of Object.entries(groups).entries()) {
			const commands = actions.split(" ");
			const rows = list.render(80);
			expect(rows[0]).toContain(theme.selectedText(`  ${group}`));
			expect(plain(rows[0]).slice(-5)).toBe(`0${index + 1}/07`);
			expect(rows.at(-1)?.trimEnd().split(" ").at(-1)).toBe(`1/${commands.length}`);
			expect(rows.slice(1, -1)).toHaveLength(Math.min(10, commands.length));
			for (const command of commands) {
				expect(list.getSelectedItem()?.value).toBe(command);
				const menu = list.render(80).join("\n");
				expect(menu).toContain(theme.selectedText(`› /${command}`));
				expect(menu).not.toContain("Original description");
				list.handleInput("\x1b[B");
			}
			expect(list.getSelectedItem()?.value).toBe(commands[0]);
			list.moveCategory(1);
		}
		expect(list.getSelectedItem()?.value).toBe("new");
	});

	it("keeps extensions in provider order and gives ten slots to commands, not headings", async () => {
		const extensions = ["skill:help", ...Array.from({ length: 10 }, (_, i) => `extra-${9 - i}`)];
		const values = [...extensions, "usage", "recovery", "undo", "agy", "model", "new", "copy", "learn", "changes"];
		const items = values.map((value) => ({ value, label: value === "undo" ? "Revert" : value }));
		const wrapped = withLyraCommandMenu({
			...provider,
			getSuggestions: vi.fn().mockResolvedValue({ prefix: "/", items }),
		});
		const result = await wrapped.getSuggestions(["/"], 0, 1, options);
		if (!result) throw new Error("Expected commands");
		const list = new SelectList(result.items, result.maxVisible ?? 5, theme);
		expect(list.render(32)).toEqual([
			theme.selectedText("  Session") + theme.description(` ${"─".repeat(16)} 01/08`),
			theme.selectedText("› /new"),
			"  /Revert",
			`${"  ↑↓  ←→ Category".padEnd(29)}1/2`,
		]);
		expect(list.render(10)[0]).toBe(theme.description("01/08"));
		list.moveCategory(-1);
		const rows = list.render(32);
		expect(plain(rows[0])).toMatch(/^ {2}Extensions ─+ 08\/08$/);
		expect(rows.slice(1, -1)).toEqual([
			theme.selectedText("› /skill:help"),
			...extensions.slice(1, 10).map((name) => `  /${name}`),
		]);
		expect(rows.at(-1)).toMatch(/ 1\/11$/);
		list.handleInput("\x1b[6~");
		expect(list.getSelectedItem()?.value).toBe("extra-0");
		expect(list.render(80).at(-2)).toBe(theme.selectedText("› /extra-0"));
		expect(list.render(80).at(-1)).toBe(`${"  ↑↓ Navigate  ←→ Category  Enter Select  Esc Back".padEnd(75)}11/11`);
		list.handleInput("\x1b[B");
		expect(list.getSelectedItem()?.value).toBe("skill:help");
		list.handleInput("\x1b[A");
		expect(list.getSelectedItem()?.value).toBe("extra-0");
		list.moveCategory(1);
		expect(list.getSelectedItem()?.value).toBe("new");
	});

	it("keeps ranked matches across categories when a prefix is typed", async () => {
		const items = ["memory", "scoped-models", "model", "name"].map((value) => ({ value, label: value }));
		const wrapped = withLyraCommandMenu({
			...provider,
			getSuggestions: vi.fn().mockResolvedValue({ prefix: "/m", items }),
		});
		const result = await wrapped.getSuggestions(["/m"], 0, 2, options);
		if (!result) throw new Error("Expected commands");
		expect(new SelectList(result.items, 10, theme).render(32).map(plain)).toEqual([
			"› /memory",
			"  /scoped-models",
			"  /model",
			"  /name",
		]);
	});

	it.each([
		["/model /tmp", "/tmp", false],
		["/tmp", "/tmp", true],
		["@file", "@file", false],
		["text /mo", "/mo", false],
	] as const)("leaves %s unchanged", async (input, prefix, force) => {
		const result = { prefix, items: [{ label: "example", value: "example" }] };
		const wrapped = withLyraCommandMenu({ ...provider, getSuggestions: vi.fn().mockResolvedValue(result) });
		expect(await wrapped.getSuggestions([input], 0, input.length, { ...options, force })).toBe(result);
	});
});
