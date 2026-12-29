import { beforeAll, expect, it } from "vitest";
import type { ToolRenderContext } from "../src/core/extensions/types.ts";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => {
	initTheme("dark");
});
const source = Array.from({ length: 18 }, (_, i) => `MixedCase${i + 1}`).join("\n");
const tools = createAllToolRenderers();
function render(name: keyof typeof tools, expanded: boolean, rail?: boolean) {
	const args = { path: "Src/Foo.txt", command: "echo MixedCase", pattern: "FooBar", content: source };
	const context: ToolRenderContext & { rail?: boolean } = {
		rail,
		args,
		expanded,
		toolCallId: "test",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: process.cwd(),
		executionStarted: false,
		argsComplete: true,
		isPartial: false,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 3,
		keyText: (id) => (id === "app.tools.expand" ? "ctrl+j" : ""),
		keyHint: () => "",
	};
	const tool = tools[name];
	const call = tool.renderCall!(args, theme, context);
	const result = tool.renderResult!(
		{
			content: [{ type: "text", text: source }],
			details:
				name === "edit"
					? {
							diff: source
								.split("\n")
								.map((line, i) => `+${i + 1} ${line}`)
								.join("\n"),
						}
					: undefined,
		},
		context,
		theme,
		context,
	);
	const raw = [...call.render(120), ...result.render(120)].join("\n");
	return { raw, text: stripAnsi(raw) };
}
for (const name of ["read", "write", "edit", "bash", "grep"] as const) {
	it(`${name} keeps rail content transparent and expands without changing data`, () => {
		const { raw, text } = render(name, false, true);
		expect(text.startsWith(`${name.toUpperCase()} `)).toBe(true);
		expect(text).toContain(name === "bash" ? "echo MixedCase" : "Src/Foo.txt");
		if (name === "grep") expect(text).toContain("/FooBar/ IN");
		expect(raw).not.toMatch(/\x1b\[48;/);
		expect(text).toContain("CTRL+J TO EXPAND");
		expect(text).not.toContain("MixedCase9");
		const full = render(name, true, true).text;
		expect(full).toContain("MixedCase9");
		expect(full).toContain("MixedCase18");
		expect(full).not.toContain("TO EXPAND");
		const original = render(name, false).text.trimStart();
		expect(original.startsWith(name === "bash" ? "$ " : `${name} `)).toBe(true);
		expect(render(name, false, false).text.trimStart()).toBe(original);
	});
}
it("does not restyle powershell", () => {
	expect(render("powershell", false, true)).toEqual(render("powershell", false));
});
