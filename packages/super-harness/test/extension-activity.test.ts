import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
	type AgentToolResult,
	DefaultResourceLoader,
	type ExtensionToolContext,
	SettingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { createSuperHarnessExtension } from "../src/extension.ts";
import { createEmptyUsage, SubHarnessRunner } from "../src/runner.ts";

async function loadExtension() {
	const cwd = mkdtempSync(join(tmpdir(), "pi-super-harness-activity-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noPromptTemplates: true,
		noThemes: true,
		noSkills: true,
		extensionFactories: [createSuperHarnessExtension({ cwd, agentDir: cwd })],
	});
	await loader.reload();
	const { extensions, errors, runtime } = loader.getExtensions();
	expect(errors).toEqual([]);
	runtime.getThinkingLevel = () => "off";
	return { cwd, extension: extensions[0] };
}

it("restores the remaining parallel tool's TUI working message before returning to thinking", async () => {
	const { cwd, extension } = await loadExtension();
	const setWorkingMessage = vi.fn();
	const ctx = { cwd, mode: "tui", hasUI: true, ui: { setWorkingMessage } };
	const start = extension.handlers.get("tool_execution_start")![0];
	const end = extension.handlers.get("tool_execution_end")![0];
	const shutdown = extension.handlers.get("session_shutdown")![0];
	onTestFinished(async () => {
		await shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
	});

	const read = { toolCallId: "read-1", toolName: "read" };
	const grep = { toolCallId: "grep-1", toolName: "grep" };
	await start({ type: "tool_execution_start", ...read, args: { path: "src/index.ts" } }, ctx);
	expect(setWorkingMessage).toHaveBeenLastCalledWith("LYRA › READ");
	await start({ type: "tool_execution_start", ...grep, args: { pattern: "export" } }, ctx);
	expect(setWorkingMessage).toHaveBeenLastCalledWith("LYRA › GREP");
	await end({ type: "tool_execution_end", ...grep, result: { content: [] }, isError: false }, ctx);
	expect(setWorkingMessage).toHaveBeenLastCalledWith("LYRA › READ");
	await end({ type: "tool_execution_end", ...read, result: { content: [] }, isError: false }, ctx);
	expect(setWorkingMessage).toHaveBeenLastCalledWith("LYRA › THINKING");
	await start({ type: "tool_execution_start", toolCallId: "missing", toolName: "invoke_harness", args: null }, ctx);
	expect(setWorkingMessage).toHaveBeenLastCalledWith("LYRA › WORKING");
	await start({ type: "tool_execution_start", toolCallId: "bad", toolName: "read\x1b[2J\n", args: {} }, ctx);
	expect(setWorkingMessage).toHaveBeenLastCalledWith("LYRA › READ");
});

it("renders bounded live and final invoke_harness edits without serializing previews", async () => {
	const { cwd, extension } = await loadExtension();
	const tool = extension.tools.get("invoke_harness")?.definition;
	if (!tool?.renderResult) throw new Error("Missing invoke_harness renderer");
	const renderResult = tool.renderResult;
	const theme = { getColorMode: () => "truecolor", fg: (_color: string, text: string) => text } as Theme;
	const ctx = { cwd, mode: "tui", hasUI: true, ui: { setStatus: vi.fn() } } as unknown as ExtensionToolContext;
	const params = { harnessId: "coding", task: "Apply change" };
	const updates: AgentToolResult<unknown>[] = [];
	function render(result: AgentToolResult<unknown>, isPartial: boolean, expanded = true) {
		const options = { isPartial, expanded };
		const context = { ...options, cwd, args: params } as Parameters<typeof renderResult>[3];
		return renderResult(result, options, theme, context);
	}

	const runner = vi.spyOn(SubHarnessRunner.prototype, "execute");
	onTestFinished(() => runner.mockRestore());
	runner.mockImplementation(async (_request, { onEvent, onActivity } = {}) => {
		onEvent?.({ kind: "start", ...params });
		const live = render(updates[0], true);
		// Only the footer should spin while the specialist works.
		expect(stripVTControlCharacters(live.render(160).join("\n")).trim()).toMatch(
			/^CODING » CODING +[‹›/]+ +RUNNING$/u,
		);
		const edit = { harnessId: params.harnessId, id: "edit-1", tool: "edit" };
		const args = { path: "src/preview.ts", newText: "raw-input" };
		onActivity?.({ kind: "start", ...edit, args });
		onEvent?.({ kind: "tool_start", harnessId: edit.harnessId, toolName: edit.tool, args });
		const progress = render(updates[1], true);
		expect(stripVTControlCharacters(progress.render(160).join("\n"))).toMatch(
			/CODING » EDIT src\/preview.ts +.+ RUNNING/,
		);
		const diff = "-1 before-edit\n+1 after-edit\n+2 two\n+3 three\n+4 four\n+5 five\n+6 overflow";
		onActivity?.({ kind: "end", ...edit, isError: false, result: { details: { diff } } });
		// Tool completion repaints the existing component without another progress update.
		expect(updates).toHaveLength(2);
		expectPreview(progress.render(160));
		const usage = createEmptyUsage();
		return {
			mode: "single",
			usage,
			results: [{ kind: "completed", ...params, output: "Applied", handoffNote: "", turns: 1, usage }],
		};
	});

	const result = await tool.execute("invoke-1", params, undefined, (update) => updates.push(update), ctx);
	const final = render(result, false).render(160);
	expectPreview(final);
	expect(final.join("\n")).toContain("Applied");
	expect(render(result, false, false).render(160).join("\n")).not.toContain("after-edit");
	expect(JSON.stringify({ updates, result })).not.toMatch(/preview|raw-input|before-edit|after-edit|overflow|"diff"/);
});

function expectPreview(lines: readonly string[]) {
	const text = lines.join("\n");
	expect(stripVTControlCharacters(text)).toMatch(/CODING » EDIT src\/preview.ts +✓ DONE/);
	expect(text).toContain("-1 before-edit");
	expect(text).toContain("+1 after-edit");
	expect(text).toContain("+5 five");
	expect(text).not.toMatch(/overflow|raw-input/);
}
