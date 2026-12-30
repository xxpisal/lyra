// Exercise local intelligence through the real command handlers with a private temporary agent directory.
import {
	existsSync,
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
import { type ContextUsage, createEventBus, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../coding-agent/src/core/extensions/loader.ts";
import { registerIntelligence } from "../src/intelligence.ts";
import { registerMemory } from "../src/memory.ts";

let root: string;
let cwd: string;
let agent: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "lyra-intelligence-"));
	cwd = join(root, "repo");
	mkdirSync(cwd);
	agent = join(root, "agent");
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

async function fixture(branch: unknown[] = []) {
	const recall = vi.fn<ReturnType<typeof registerMemory>>();
	const { commands } = await loadExtensionFromFactory(
		(pi) => {
			recall.mockImplementation(registerMemory(pi));
			registerIntelligence(pi, recall);
		},
		cwd,
		createEventBus(),
		createExtensionRuntime(),
	);
	expect([...commands.keys()]).toEqual(["memory", "brain", "context", "forge"]);
	const ui = {
		notify: vi.fn<ExtensionCommandContext["ui"]["notify"]>(),
		confirm: vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(false),
		select: vi.fn<ExtensionCommandContext["ui"]["select"]>(),
	};
	const ctx = {
		cwd,
		hasUI: true,
		ui,
		model: { provider: "local", id: "example" },
		sessionManager: { getBranch: () => branch },
		getContextUsage: vi.fn<() => ContextUsage | undefined>(),
	};
	async function run(name: string, args = "") {
		ui.notify.mockClear();
		await commands.get(name)!.handler(args, ctx as unknown as ExtensionCommandContext);
		return ui.notify.mock.calls.at(-1)?.[0] ?? "";
	}
	return { run, ctx, ui, recall };
}

describe("/brain", () => {
	it("maps live imports and features without exposing commands, only recalling requested facts", async () => {
		const { run, ui, ctx, recall } = await fixture();
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(
			join(cwd, ".pi", "feature-map.json"),
			JSON.stringify([{ id: "parse-input", entryFiles: ["parser.ts"], verifyCommand: "private-command" }]),
		);
		writeFileSync(join(cwd, "parser.ts"), "export const parser = 1;");
		writeFileSync(join(cwd, "parser.test.ts"), "import './parser.js';");
		const map = await run("brain");
		expect(map).toContain("parser.ts · 1 importers");
		expect(map).toContain("parse-input: parser.ts");
		expect(map).not.toContain("private-command");
		expect(existsSync(agent)).toBe(false);
		ui.confirm.mockResolvedValue(true);
		await run("memory", "lesson Parser accepts XML");
		await run("memory", "add UI supports themes");
		expect(await run("brain")).not.toContain("XML");
		expect(recall).not.toHaveBeenCalled();
		const results = await run("brain", "parser");
		expect(recall).toHaveBeenCalledExactlyOnceWith(cwd, "parser");
		expect(results).toContain("Parser accepts XML");
		expect(results).not.toContain("themes");
		ctx.hasUI = false;
		expect(await run("brain", "parser")).toContain("interactive");
	});
	it("does not follow feature metadata symlinks", async () => {
		mkdirSync(join(cwd, ".pi"));
		const outside = join(root, "outside.json");
		writeFileSync(outside, '[{"id":"private","entryFiles":[]}]');
		symlinkSync(outside, join(cwd, ".pi", "feature-map.json"));
		const { run } = await fixture();
		expect(await run("brain")).toContain("invalid or unsafe");
	});
});

const assistant = {
	type: "message",
	message: {
		role: "assistant",
		provider: "local",
		model: "example",
		stopReason: "stop",
		content: [],
		usage: { input: 20, cacheRead: 70, cacheWrite: 10, output: 500 },
	},
};

describe("/context", () => {
	it("separates active pressure from last prompt cache and suggests only manual actions", async () => {
		const { ctx, run } = await fixture([assistant]);
		ctx.getContextUsage.mockReturnValue({ tokens: 860, contextWindow: 1000, percent: 86 });
		const report = await run("context");
		expect(report).toContain("860/1000");
		expect(report).toContain("140 remaining · high");
		expect(report).toContain("100 tokens (10% of budget, low)");
		expect(report).toContain("cache read 70 (70.0%), write 10");
		ctx.model.id = "other";
		expect(await run("context")).not.toContain("10% of budget");
		expect(report).toContain("committed HEAD only");
		expect(report).toContain("/compact");
		expect(existsSync(agent)).toBe(false);
	});
	it("does not reuse stale cache or invent pressure after compaction", async () => {
		const { ctx, run } = await fixture([assistant, { type: "compaction" }]);
		ctx.getContextUsage.mockReturnValue({ tokens: null, percent: null, contextWindow: 1000 });
		const report = await run("context");
		expect(report).toContain("unknown · budget 1000");
		expect(report).toContain("cache: unknown");
		expect(report).not.toContain("70%");
	});
});

function task(id: string, error = false, stop = "stop") {
	const tools = ["read", "bash"];
	return [
		{ role: "user", content: `check private-request ${id}` },
		{
			role: "assistant",
			stopReason: "toolUse",
			content: tools.map((name) => ({
				type: "toolCall",
				id: id + name,
				name,
				arguments: { command: "echo private-command" },
			})),
		},
		...tools.map((toolName) => ({
			role: "toolResult",
			toolName,
			toolCallId: id + toolName,
			isError: error,
			content: [{ type: "text", text: "private-output" }],
		})),
		{ role: "assistant", stopReason: stop, content: [] },
	].map((message) => ({ type: "message", message }));
}

describe("/forge skills", () => {
	it("excludes failed, aborted and incomplete tasks", async () => {
		const { run, ui } = await fixture([
			...task("a"),
			...task("b", true),
			...task("c", false, "aborted"),
			...task("d").slice(0, -1),
		]);
		expect(await run("forge", "skills save")).toContain("No repeated pattern");
		expect(ui.confirm).not.toHaveBeenCalled();
		expect(existsSync(agent)).toBe(false);
	});
	it("refuses a private directory replaced during review", async () => {
		const { run, ui } = await fixture([...task("a"), ...task("b")]);
		ui.confirm.mockImplementationOnce(async () => {
			mkdirSync(agent);
			symlinkSync(cwd, join(agent, "project-memory"), "junction");
			return true;
		});
		expect(await run("forge", "save")).toContain("destination changed");
		expect(readdirSync(cwd)).toEqual([]);
	});
	it("previews without writing, then saves only exact reviewed versions outside skill discovery", async () => {
		const { run, ui, ctx } = await fixture([...task("a"), ...task("b")]);
		const preview = await run("forge", "skills");
		expect(preview).toContain("2 completed verification tasks");
		expect(preview).not.toMatch(/private-|echo/);
		expect(ui.confirm).not.toHaveBeenCalled();
		await run("forge", "skills save");
		expect(ui.confirm).toHaveBeenCalledOnce();
		expect(existsSync(agent)).toBe(false);
		ui.confirm.mockResolvedValue(true);
		await run("forge", "skills save");
		await run("forge", "skills save");
		expect(readdirSync(cwd)).toEqual([]);
		expect(readdirSync(agent)).toEqual(["project-memory"]);
		const dir = join(agent, "project-memory");
		const files = readdirSync(dir).sort();
		expect(files).toHaveLength(2);
		for (const [i, file] of files.entries()) {
			const skill = readFileSync(join(dir, file), "utf8");
			expect(skill).toContain(`version: ${i + 1}`);
			expect(skill).not.toMatch(/private-|echo/);
			expect(ui.confirm.mock.calls[i + 1][1]).toContain(skill);
		}
		ctx.hasUI = false;
		expect(await run("forge", "save")).toContain("interactive");
		expect(ui.confirm).toHaveBeenCalledTimes(3);
	});
});
