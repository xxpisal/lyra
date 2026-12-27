import { renameSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import {
	citedSources,
	describeHandoffSources,
	type HandoffSources,
	observeHandoffRead,
} from "../src/handoff-sources.ts";

const body = "original source\r\n";
function result(text = body): ToolResultMessage {
	return {
		role: "toolResult",
		toolName: "read",
		toolCallId: "1",
		timestamp: 1,
		isError: false,
		content: [{ type: "text", text }],
	};
}

describe("handoff sources", () => {
	it("accepts only simple workspace-relative names", () => {
		const sources: HandoffSources = new Map();
		for (const path of [
			undefined,
			2,
			"",
			"../x",
			"src/../x",
			"./x",
			"/x",
			"C:\\x",
			"a//b",
			"a b",
			"x\n",
			"a:1",
			"a`b",
			"a/.env.local",
			".git/config",
			"data.env",
			"id_rsa",
			"x/id_ed25519",
			"a.key",
			"a.PEM",
		]) {
			observeHandoffRead(sources, { path }, result());
		}
		expect(sources.size).toBe(0);
	});

	it("invalidates an earlier read on errors, ranges, partial or filtered output", () => {
		const path = "src/x.ts";
		const invalid: ToolResultMessage[] = [
			{ ...result(), isError: true },
			{ ...result(), details: {} },
			{ ...result(), nestedCalls: { calls: [], complete: true } },
			{ ...result(), content: [...result().content, ...result().content] },
			{ ...result(), content: [{ type: "image", data: "", mimeType: "image/png" }] },
			...[
				"",
				"[cut: 2]",
				"[Showing lines 1-3]",
				"[2 more lines in file]",
				"[Line 1 is long and exceeds 50KB]",
				"Read image file x",
				"image omitted:",
				"unsupported image",
				"[PROMPT INJECTION FIREWALL]",
				"[Output blocked by input firewall.]",
				"[REDACTED_SECRET:private-key]",
				"é".repeat(8193),
			].map(result),
		];
		for (const read of invalid) {
			const sources: HandoffSources = new Map();
			observeHandoffRead(sources, { path }, result());
			observeHandoffRead(sources, { path }, read);
			observeHandoffRead(sources, { path }, result("different"));
			expect(citedSources(sources, "`src/x.ts`").size).toBe(0);
		}
		for (const args of [
			{ path, offset: 1 },
			{ path, limit: 2 },
			{ path, extra: true },
		]) {
			const sources: HandoffSources = new Map();
			observeHandoffRead(sources, { path }, result());
			observeHandoffRead(sources, args, result());
			expect(citedSources(sources, "`src/x.ts`").size).toBe(0);
		}
	});

	it("bounds recent files and keeps conflicting reads out of this attempt only", () => {
		const sources: HandoffSources = new Map();
		for (let i = 0; i < 16; i++) observeHandoffRead(sources, { path: `f${i}` }, result());
		observeHandoffRead(sources, { path: "f0" }, result());
		observeHandoffRead(sources, { path: "new" }, result("é".repeat(8192)));
		expect(sources.size).toBe(16);
		expect(sources.has("f1")).toBe(false);
		expect(sources.has("f0")).toBe(true);
		for (const text of ["changed", body]) observeHandoffRead(sources, { path: "f0" }, result(text));
		expect(citedSources(sources, "`f0`").size).toBe(0);
		const next: HandoffSources = new Map();
		observeHandoffRead(next, { path: "f0" }, result());
		expect(next.has("f0")).toBe(true);
	});

	it("never cites or reports conflicts after partial reads, eviction pressure or different text", async () => {
		const sources: HandoffSources = new Map();
		for (let i = 0; i < 16; i++) {
			const path = `f${i}`;
			observeHandoffRead(sources, { path }, result());
			observeHandoffRead(sources, { path }, result("conflict"));
			observeHandoffRead(sources, { path, limit: 1 }, result("partial"));
			observeHandoffRead(sources, { path }, result("different"));
		}
		observeHandoffRead(sources, { path: "extra" }, result());
		observeHandoffRead(sources, { path: "f0" }, result());
		expect(sources.size).toBe(16);
		expect(citedSources(sources, "`f0` `extra`").size).toBe(0);
		expect(await describeHandoffSources(".", sources)).toBe("");
	});

	it("selects at most four distinct exact backtick citations, never prose or unseen paths", async () => {
		const sources: HandoffSources = new Map();
		for (const path of ["src/x.ts", "a", "b", "c", "d"]) observeHandoffRead(sources, { path }, result());
		const none = citedSources(sources, "src/x.ts `unknown` a `b:0` `c:2:3` ``d``");
		expect(await describeHandoffSources(".", none)).toBe("");
		expect([...citedSources(sources, "`src/x.ts:42` `a` `a` `c` `b` `d`").keys()]).toEqual([
			"src/x.ts",
			"a",
			"c",
			"b",
		]);
	});

	it("compares exact bytes and reports mixed freshness without contents", async ({ onTestFinished }) => {
		const cwd = await mkdtemp(join(tmpdir(), "handoff-"));
		onTestFinished(() => rm(cwd, { recursive: true, force: true }));
		const sources: HandoffSources = new Map();
		for (const path of ["current", "changed", "gone", "large"]) {
			await writeFile(join(cwd, path), body);
			observeHandoffRead(sources, { path }, result());
		}
		await writeFile(join(cwd, "changed"), "original source\n\n");
		await rm(join(cwd, "gone"));
		await writeFile(join(cwd, "large"), body.repeat(2048));
		const report = await describeHandoffSources(cwd, sources);
		expect(report).toContain("source text only");
		expect(report).toContain("Source matches: current");
		for (const path of ["changed", "gone", "large"]) expect(report).toContain(`Recheck source: ${path}`);
		expect(report).not.toContain("original source");
	});

	it("matches nested files but rejects an identical replacement after reading", async ({ onTestFinished }) => {
		const cwd = await mkdtemp(join(tmpdir(), "handoff-"));
		onTestFinished(() => rm(cwd, { recursive: true, force: true }));
		const path = "src/lib/x";
		await mkdir(join(cwd, "src/lib"), { recursive: true });
		await writeFile(join(cwd, path), body);
		await writeFile(join(cwd, "replacement"), body);
		const sources = new Map([[path, body]]);
		expect(await describeHandoffSources(cwd, sources)).toContain(`Source matches: ${path}`);

		// Swap the name at the byte comparison, without relying on filesystem timing.
		const equals = Buffer.prototype.equals;
		const comparison = vi.spyOn(Buffer.prototype, "equals").mockImplementation(function (this: Buffer, other) {
			if (equals.call(this, Buffer.from(body))) {
				comparison.mockRestore();
				renameSync(join(cwd, "replacement"), join(cwd, path));
			}
			return equals.call(this, other);
		});
		onTestFinished(() => comparison.mockRestore());
		expect(await describeHandoffSources(cwd, sources)).toContain(`Recheck source: ${path}`);
	});

	it("rejects directories and links even when the target has identical bytes", async ({ onTestFinished }) => {
		const root = await mkdtemp(join(tmpdir(), "handoff-"));
		onTestFinished(() => rm(root, { recursive: true, force: true }));
		const cwd = join(root, "workspace");
		await mkdir(join(cwd, "src"), { recursive: true });
		await writeFile(join(cwd, "src/x"), body);
		await writeFile(join(root, "x"), body);
		await symlink(join(cwd, "src/x"), join(cwd, "link"));
		await symlink(join(cwd, "src"), join(cwd, "alias"), "dir");
		await symlink(root, join(cwd, "outside"), "dir");
		const sources: HandoffSources = new Map();
		for (const path of ["src", "link", "alias/x", "outside/x"]) observeHandoffRead(sources, { path }, result());
		const report = await describeHandoffSources(cwd, sources);
		for (const path of sources.keys()) expect(report).toContain(`Recheck source: ${path}`);
		expect(report).not.toContain("Source matches");
	});
});
