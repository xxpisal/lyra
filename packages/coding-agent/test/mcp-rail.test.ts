import { expect, it } from "vitest";
import type { ToolRenderContext } from "../src/core/extensions/types.ts";
import { createMcpToolRenderers } from "../src/extensions/mcp/tools.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

it("keeps MCP identifiers and data intact in compact and expanded rail views", () => {
	initTheme("dark");
	const context = {
		rail: true,
		args: { query: "Pi" },
		toolCallId: "call",
		invalidate() {},
		lastComponent: undefined,
		state: {},
		cwd: "/",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: true,
		durationMs: 10,
		outputPad: 0,
		keyText: (id) => (id === "app.tools.expand" ? "shift+f2" : ""),
		keyHint: () => "",
	} satisfies ToolRenderContext & { rail: boolean };
	const { renderCall, renderResult } = createMcpToolRenderers("MyDocs/findPage");
	if (!renderCall || !renderResult) throw new Error("Missing MCP renderers");
	expect(stripAnsi(renderCall(context.args, theme, context).render(100).join("")).trim()).toBe(
		`MCP  MyDocs/findPage query="Pi"`,
	);
	const result = {
		content: [
			{ type: "text" as const, text: "Denied\nTwo\nThree\nLastLine" },
			{ type: "image" as const, mimeType: "image/png", data: "" },
		],
		details: { fullOutputPath: "/tmp/Mixed" },
	};
	const preview = renderResult(result, context, theme, context);
	const lines = preview.render(100);
	expect(stripAnsi(lines[0])).toContain("Denied");
	expect(stripAnsi(lines.join("\n"))).toContain("+ 2 MORE  SHIFT+F2 TO EXPAND");
	const expanded = { ...context, expanded: true, lastComponent: preview };
	const output = stripAnsi(renderResult(result, expanded, theme, expanded).render(100).join("\n"));
	expect(output).toContain("LastLine");
	expect(output).toMatch(/image/i);
	expect(output).toContain("FULL OUTPUT: /tmp/Mixed");
	expect(output).not.toContain("TO EXPAND");
});
