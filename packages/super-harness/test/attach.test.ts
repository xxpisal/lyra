import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileAttachment, listAttachableFiles, registerAttachCommand } from "../src/attach.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("/attach file attachment", () => {
	it("appends @path cleanly without duplicating existing attachments", () => {
		expect(appendFileAttachment("", "src/app.ts")).toBe("@src/app.ts ");
		expect(appendFileAttachment("Explain this", "src/app.ts")).toBe("Explain this @src/app.ts ");
		expect(appendFileAttachment("Explain @src/app.ts", "src/app.ts")).toBe("Explain @src/app.ts");
	});

	it("lists workspace files and attaches exact or picked files into the TUI composer", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "lyra-attach-"));
		tempDirs.push(cwd);
		mkdirSync(join(cwd, "src"), { recursive: true });
		writeFileSync(join(cwd, "src", "auth.ts"), "export const ok = true;\n");
		writeFileSync(join(cwd, "src", "billing.ts"), "export const price = 10;\n");

		expect(listAttachableFiles(cwd, "auth")).toEqual(["src/auth.ts"]);

		const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
		const pi = {
			registerCommand(
				name: string,
				def: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
			) {
				commands.set(name, def.handler);
			},
		} as unknown as ExtensionAPI;

		registerAttachCommand(pi);
		const handler = commands.get("attach");
		expect.assert(handler);

		let editorText = "Review";
		const notify = vi.fn();
		const select = vi.fn(async () => "src/billing.ts");
		const setEditorText = vi.fn((text: string) => {
			editorText = text;
		});
		const ctx = {
			cwd,
			hasUI: true,
			mode: "tui",
			ui: {
				notify,
				select,
				getEditorText: () => editorText,
				setEditorText,
			},
		} as unknown as ExtensionCommandContext;

		// Direct path attach
		await handler("src/auth.ts", ctx);
		expect(editorText).toBe("Review @src/auth.ts ");
		expect(select).not.toHaveBeenCalled();

		// Interactive picker attach
		await handler("bill", ctx);
		expect(select).toHaveBeenCalledOnce();
		expect(editorText).toBe("Review @src/auth.ts @src/billing.ts ");
	});
});
