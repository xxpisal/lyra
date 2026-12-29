import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerProjectAnalysis } from "../src/project-analysis.ts";

let base: string;
let cwd: string;

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), "lyra-project-"));
	cwd = join(base, "workspace");
	await put("src/core/a.ts", `export { b } from './b.js'; import './a';`);
	await put("src/core/b.tsx", `import type { A } from './a'; export const b = 1;`);
	await put("src/ui/index.ts", `import '../core/a';`);
	await put("test/ui.test.mjs", `require('../src/ui');`);
});

afterEach(async () => rm(base, { recursive: true, force: true }));

async function put(path: string, text: string) {
	await mkdir(dirname(join(cwd, path)), { recursive: true });
	await writeFile(join(cwd, path), text);
}

async function run(name: string, args = ""): Promise<string> {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	registerProjectAnalysis({ registerCommand } as unknown as ExtensionAPI);
	const notify = vi.fn<ExtensionCommandContext["ui"]["notify"]>();
	const ctx = { cwd, ui: { notify } } as unknown as ExtensionCommandContext;
	const command = registerCommand.mock.calls.find(([id]) => id === name)![1];
	await command.handler(args, ctx);
	expect(notify).toHaveBeenCalledOnce();
	return notify.mock.calls[0][0];
}

describe("/graph", () => {
	it("summarizes, searches and resolves both directions without evaluating source", async () => {
		await put(
			"extra.js",
			`throw Error(); /* import './bad' */ // require('./missing')
const text = "import './bad'"; import('../outside'); import('./src/ui'); require('./computed' + suffix);`,
		);
		expect(await run("graph")).toContain("5 files, 6 dependencies, 1 unresolved");
		expect(await run("graph", "search CORE")).toContain("Path matches (2)");
		const detail = await run("graph", "./src/ui/index.ts");
		expect(detail).toContain("Imports (1): src/core/a.ts");
		expect(detail).toContain("Imported by (2): extra.js, test/ui.test.mjs");
		await put("extra.js", "");
		expect(await run("graph", "src/ui/index.ts")).toContain("Imported by (1): test/ui.test.mjs");
	});

	it("limits display and rejects unsafe lookups", async () => {
		for (let i = 0; i < 12; i++) await put(`item${i}.ts`, "");
		expect(await run("graph", "search item")).toContain("12; 2 more not shown");
		for (const input of ["../outside.ts", "/tmp/a.ts", "a\u001b[2J.ts", "search"]) {
			expect(await run("graph", input)).toContain("Usage:");
		}
		expect(await run("impact")).toContain("Usage:");
		expect(await run("impact", "missing.ts")).toContain("Not indexed");
	});

	it("skips links, hidden and generated files, binaries and oversized sources", async () => {
		await put("../outside/x.ts", "");
		await symlink(join(base, "outside"), join(cwd, "external"), "junction");
		await link(join(base, "outside/x.ts"), join(cwd, "linked.ts"));
		for (const path of [".private.ts", "dist/app.js", "node_modules/lib/index.js", "x.generated.ts"])
			await put(path, "");
		await put("large.ts", "x".repeat(256 * 1024 + 1));
		await put("binary.ts", "a\0b");
		const report = await run("graph");
		expect(report).toContain("Partial scan");
		expect(report).toContain("4 files");
	});
});

describe("/impact", () => {
	it("traces reverse reachability through cycles and matches only affected entry files", async () => {
		await put(
			".pi/feature-map.json",
			JSON.stringify([
				{ id: "screen", entryFiles: ["./src/ui/index.ts"], verifyCommand: "never-print" },
				{ id: "other", entryFiles: ["elsewhere.ts"] },
				{ id: "base", entryFiles: ["src/core/a.ts"] },
			]),
		);
		const report = await run("impact", "src/core/a.ts");
		expect(report).toContain("Direct importers (2): src/core/b.tsx, src/ui/index.ts");
		expect(report).toContain("Indirect importers (1): test/ui.test.mjs");
		expect(report).toContain("Candidate tests (1): test/ui.test.mjs");
		expect(report).toContain("Candidate features by entry file (2): screen, base");
		expect(report).not.toContain("never-print");
	});

	it("distinguishes missing, invalid and symlinked metadata", async () => {
		expect(await run("impact", "src/core/a.ts")).toContain("no .pi/feature-map.json");
		await put(".pi/feature-map.json", `[{"id":"bad\\u001b","entryFiles":[]}]`);
		expect(await run("impact", "src/core/a.ts")).toContain("invalid or unsafe");
		await rm(join(cwd, ".pi"), { recursive: true });
		await put("../outside/feature-map.json", "[]");
		await symlink(join(base, "outside"), join(cwd, ".pi"), "junction");
		expect(await run("impact", "src/core/a.ts")).toContain("invalid or unsafe");
	});
});

describe("/architecture", () => {
	it("reports cyclic components including self loops and checks only direct segment-boundary bans", async () => {
		await put("src/ui2/index.ts", `import '../core/a';`);
		await put("self.ts", `import './self';`);
		await put(
			".pi/architecture.json",
			JSON.stringify({
				forbidden: [
					{ from: "src/ui", to: "src/core" },
					{ from: "test", to: "src/core/a.ts" },
					{ from: "gone", to: "src/ui" },
				],
			}),
		);
		const report = await run("architecture");
		expect(report).toContain("not routes) (2)");
		expect(report).toContain("src/core/a.ts + src/core/b.tsx");
		expect(report).toContain("self.ts");
		expect(report).toContain("Direct violations across 3 rules (1): src/ui/index.ts -> src/core/a.ts");
		expect(report).toContain("unindexed endpoints (1): gone -> src/ui");
	});

	it("does not invent rules or silently accept malformed policy", async () => {
		expect(await run("architecture")).toContain("Missing .pi/architecture.json; rules not checked");
		for (const text of [
			"{",
			"null",
			`{"forbidden":[{"from":"src","to":"../bad"}]}`,
			`{"forbidden":[{"from":"src","to":"test","except":"x"}]}`,
		]) {
			await put(".pi/architecture.json", text);
			expect(await run("architecture")).toContain("Invalid or unsafe .pi/architecture.json; rules not checked");
		}
	});
});
