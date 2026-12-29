// Exercise the ls and find renderer slots in the same order as ToolExecutionComponent.
import { stripVTControlCharacters as plain } from "node:util";
import type { ExtensionAPI, Theme, ToolRendererResolver, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { registerLsRenderer } from "../src/ls-renderer.ts";

const theme = {
	fg: (_color: string, text: string) => `\x1b[32m${text}\x1b[39m`,
	bold: (text: string) => text,
} as Theme;

function resolver() {
	let resolve!: ToolRendererResolver;
	registerLsRenderer({
		registerToolRenderer(renderer) {
			resolve = renderer;
		},
	} as ExtensionAPI);
	return resolve;
}

type Context = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

function slots(name: "ls" | "find", options: Partial<Context> = {}) {
	const renderer = resolver()(name, () => undefined)!;
	const args = { path: "MyDir/", limit: 45, pattern: "Src/**/*.TS" };
	const context: Context = {
		args,
		toolCallId: "id",
		state: {},
		cwd: "/",
		invalidate() {},
		lastComponent: undefined,
		executionStarted: true,
		argsComplete: true,
		expanded: false,
		isPartial: false,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 0,
		keyHint: () => "",
		keyText: (id) => (id === "app.tools.expand" ? "alt+e" : ""),
		...options,
	};
	const call = renderer.renderCall!(args, theme, context);
	return {
		call,
		result(text: string, details?: unknown) {
			return renderer.renderResult!({ content: [{ type: "text", text }], details }, context, theme, context);
		},
	};
}

function view(text: string, options: Partial<Context> = {}, details?: unknown, name: "ls" | "find" = "ls") {
	const { call, result: renderResult } = slots(name, options);
	const result = renderResult(text, details);
	return (width = 70) => {
		const rows = [...call.render(width), ...result.render(width)];
		expect(rows.join("\n")).not.toContain("\x1b[2J");
		return rows.map(plain);
	};
}

const files = ["Src/", "ReadMe.md", "東京/", "e\u0301.txt", "five", "six", "seven", "eight", "Last"];

describe("Lyra tool views", () => {
	it("takes over only ls and find and supplies a rail even without a renderer", () => {
		const resolve = resolver();
		const next = vi.fn(() => undefined);
		for (const name of ["ls", "find"]) {
			expect(resolve(name, next)).toMatchObject({
				renderShell: "rail",
				renderCall: expect.any(Function),
				renderResult: expect.any(Function),
			});
		}
		expect(next).not.toHaveBeenCalled();
		expect(resolve("unknown", next)).toEqual({ renderShell: "rail" });
		expect(next).toHaveBeenCalledOnce();
	});

	it.each(["read", "mcp__server__find", "harness"])("preserves downstream %s renderers", (name) => {
		const other: ToolRenderers = { renderShell: "self", renderCall: vi.fn(), renderResult: vi.fn() };
		const next = vi.fn(() => other);
		expect(resolver()(name, next)).toEqual({ ...other, renderShell: "rail" });
		expect(next).toHaveBeenCalledOnce();
		expect(other.renderShell).toBe("self");
	});

	it("reuses unchanged rows and rebuilds both slots on resize or invalidation", () => {
		const { call, result } = slots("ls");
		for (const component of [call, result("Src/\nReadMe.md")]) {
			const wide = component.render(70);
			expect(component.render(70)).toBe(wide);
			const narrow = component.render(18);
			expect(narrow.length).toBeGreaterThan(wide.length);
			expect(component.render(18)).toBe(narrow);
			component.invalidate();
			const refreshed = component.render(18);
			expect(refreshed).not.toBe(narrow);
			expect(refreshed).toEqual(narrow);
		}
	});

	it("refreshes an already rendered header when results change the count", () => {
		const { call, result } = slots("find");
		expect(plain(call.render(70)[0])).not.toContain("MATCH");
		result("A");
		expect(plain(call.render(70)[0])).toMatch(/1 MATCH$/);
		result("A\nB");
		expect(plain(call.render(70)[0])).toMatch(/2 MATCHES$/);
	});

	it("shows find patterns, roots and paths without counting the notice", () => {
		const notice = "[2 results limit reached. Use limit=4 for more, or refine pattern]";
		const render = view(`Src/A.TS\nSrc/Sub/B.TS\n\n${notice}`, {}, { resultLimitReached: 2 }, "find");
		const rows = render(90);
		expect(rows[0]).toContain("FIND  find Src/**/*.TS in MyDir/  LIMIT 45");
		expect(rows[0]).toMatch(/2 MATCHES$/);
		expect(rows[1]).toMatch(/^Src\/A.TS +Src\/Sub\/B.TS$/);
		expect(rows[2]).toBe(`TRUNCATED  ${notice}`);
		expect(render(20)).toContain("Src/Sub/B.TS");
	});

	it("distinguishes find statuses and keeps sentinel-like ls paths", () => {
		const empty = "No files found matching pattern";
		const rows = view(empty, {}, undefined, "find")();
		expect(rows[0]).toContain("0 MATCHES");
		expect(rows.slice(1)).toEqual(["NO MATCHES"]);
		expect(view(empty)()).toContain(empty);
		expect(view("", { isPartial: true }, undefined, "find")()).toContain("SEARCHING…");
		expect(view("Missing Root", { isError: true }, undefined, "find")().slice(1)).toEqual(["ERROR", "Missing Root"]);
		expect(view("A", {}, { resultLimitReached: 2 }, "find")().at(-1)).toBe("TRUNCATED  2 RESULTS LIMIT");
	});

	it("pairs eight entries and reflows to single rows without losing case or overflowing", () => {
		const render = view(files.join("\n"));
		const wide = render();
		expect(wide[0]).toMatch(/^LIST {2}ls MyDir\/ {2}LIMIT 45 +9 ENTRIES$/);
		expect(wide).toHaveLength(6);
		expect(wide[1]).toMatch(/^Src\/ +ReadMe.md$/);
		expect(wide.at(-1)).toBe("+ 1 MORE  ALT+E");
		expect(render(18)).toContain("ReadMe.md");
		for (const width of [1, 3, 8, 18, 70]) {
			for (const line of render(width)) {
				expect(line).not.toContain("│");
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});

	it("expands all entries and strips injected terminal commands", () => {
		const rows = view(`\x1b[2J${files.join("\n")}\u202e`, { expanded: true })();
		expect(rows).toContain("Last");
		expect(rows.at(-1)).toBe("− COLLAPSE  ALT+E");
	});

	it("distinguishes pending, empty and failed results", () => {
		expect(view("", { isPartial: true })()).toContain("LISTING…");
		expect(view("(empty directory)")()).toContain("EMPTY DIRECTORY");
		const error = view("Cannot read Foo", { isError: true })().join("\n");
		expect(error).toContain("ERROR\nCannot read Foo");
		expect(error).not.toContain("ENTRIES");
	});

	it("excludes ls notices from counts and retains truncation details", () => {
		const rows = view("A\n\n[1 entries limit reached. Use limit=2 for more]", {}, { entryLimitReached: 1 })();
		expect(rows[0]).toContain("1 ENTRY");
		expect(rows[2]).toContain("TRUNCATED  [1 entries limit reached. Use limit=2 for more]");
		expect(view("A", {}, { truncation: { truncated: true, maxBytes: 1024 } })()).toContain("TRUNCATED  1.0KB LIMIT");
	});
});
