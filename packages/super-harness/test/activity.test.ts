import type { Theme } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolActivity } from "../src/activity.ts";

const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` } as Theme;
const edit = { id: "a", harnessId: "worker", tool: "edit" };
const start = { ...edit, kind: "start", args: { path: "src/a.ts", newText: "not applied" } } as const;
const end = { ...edit, kind: "end", isError: false, result: null } as const;

describe("ToolActivity", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});
	it("pairs overlapping calls by harness and id, freezes durations and marks unfinished calls", () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(100);
		const activity = new ToolActivity();
		expect(activity.render(theme, false, false)).toBe("");
		activity.record(start);
		activity.record({ ...start, harnessId: "other" });
		activity.record({ ...start, id: "b" });
		clock.mockReturnValue(140);
		activity.record({ ...end, harnessId: "other", isError: true });
		clock.mockReturnValue(1500);
		activity.record(end);
		clock.mockReturnValue(2600);
		const rows = activity.render(theme, false, false).split("\n");
		expect(rows).toHaveLength(3);
		expect(rows[0]).toMatch(/worker › edit.*src\/a.ts.*done.*1\.4s/);
		expect(rows[1]).toMatch(/other › edit.*error.*40ms/);
		expect(rows[2]).toMatch(/running.*2\.5s/);
		expect(activity.render(theme, true, true)).toContain("interrupted");
	});

	it("shows only numbered Pi changes from successful edit results, in expanded mode", () => {
		const activity = new ToolActivity();
		const result = { content: "unused", details: { diff: "  8 context\n- 9 old\n+10 new\n+fake\n--- a/file" } };
		activity.record(start);
		expect(activity.render(theme, true, false)).not.toContain("not applied");
		activity.record({ ...end, result });
		expect(activity.render(theme, false, true)).not.toContain("old");
		const rendered = activity.render(theme, true, true);
		expect(rendered).toContain("<toolDiffRemoved>- 9 old</toolDiffRemoved>");
		expect(rendered).toContain("<toolDiffAdded>+10 new</toolDiffAdded>");
		expect(rendered).not.toMatch(/context|fake|unused|a\/file|not applied|\n$/);
		for (const event of [
			{ ...end, result, isError: true },
			{ ...end, result, tool: "write" },
			{ ...end, result: { diff: "+1 guessed" } },
			{ ...end, result: { details: { diff: 12 } } },
		]) {
			const other = new ToolActivity();
			other.record({ ...start, tool: event.tool });
			other.record(event);
			expect(other.render(theme, true, true)).not.toContain("toolDiff");
		}
	});

	it("excludes commands, credentials, sensitive edits and terminal controls", () => {
		const activity = new ToolActivity();
		const key = `sk-${"a".repeat(30)}`;
		activity.record({ ...start, id: "shell", tool: "bash", args: { command: "danger", path: "danger" } });
		activity.record({ ...start, id: "env", args: { path: ".env.local" } });
		activity.record({ ...end, id: "env", result: { details: { diff: "+1 confidential" } } });
		const harnessId = "worker\x1b[2J\n\u202e";
		activity.record({ ...start, id: "bad-path", args: { path: "src/\x9b31mfile\r.ts" } });
		activity.record({ ...start, harnessId });
		activity.record({
			...end,
			harnessId,
			result: { details: { diff: `+1 ${key}\n-2 password=hunter2\n+3 \x1b[32mok\x1b[0m\x07` } },
		});
		const rendered = activity.render(theme, true, true);
		expect(rendered).toContain("+3 ok");
		expect(rendered).not.toContain(key);
		expect(rendered).not.toMatch(/danger|confidential|hunter2/);
		expect(rendered.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}]/u);
		expect(rendered).toContain("worker › edit");
	});

	it.each([".envrc", "user/.netrc", ".npmrc", "auth.json", "lyra-accounts/codex.json"])("hides %s edits", (path) => {
		const activity = new ToolActivity();
		activity.record({ ...start, args: { path } });
		activity.record({ ...end, result: { details: { diff: "+1 confidential" } } });
		const rendered = activity.render(theme, true, true);
		expect(rendered).not.toContain(path);
		expect(rendered).not.toContain("confidential");
	});

	it("bounds history, changed lines and line lengths, with only recent calls collapsed", () => {
		const activity = new ToolActivity();
		const result = { details: { diff: `+1 ${"x".repeat(200)}\n`.repeat(100) } };
		for (let i = 0; i < 100; i++) {
			const id = String(i);
			activity.record({ ...start, id, args: { path: `file-${id}.ts` } });
			activity.record({ ...end, id, result });
		}
		const compact = activity.render(theme, false, true);
		expect(compact.split("\n")).toHaveLength(3);
		expect(compact).toContain("file-99.ts");
		const expanded = activity.render(theme, true, true);
		expect(expanded).not.toContain("file-79.ts");
		expect(expanded).toContain("file-80.ts");
		expect(expanded.split("\n")).toHaveLength(20 * 7);
		expect(expanded).not.toContain("x".repeat(121));
	});
});
