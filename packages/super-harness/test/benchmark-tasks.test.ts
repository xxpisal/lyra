// Exercise the public engineering fixtures through the same in-memory tools as a trial.
import { describe, expect, it } from "vitest";
import { createWorkspace, tasks } from "../src/benchmark/tasks.ts";
import type { Workspace } from "../src/benchmark/types.ts";

const references: Record<string, Record<string, string>> = {
	"bug-fix-coverage": {
		"coverage.js": `function covered(ranges) {
  let end = -Infinity, length = 0;
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    length += Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return length;
}`,
	},
	"bug-fix-peak": {
		"monitor.js": `function peak(events) {
  const changes = new Map();
  for (const [time, delta] of events) changes.set(time, (changes.get(time) ?? 0) + delta);
  let load = 0, high = 0;
  for (const time of [...changes.keys()].sort((a, b) => a - b)) high = Math.max(high, load += changes.get(time));
  return high;
}`,
	},
	"feature-bulk": {
		"cart.js": `function total(lines) {
  const groups = Map.groupBy(lines, ([sku]) => sku);
  let sum = 0;
  for (const group of groups.values()) {
    const units = group.reduce((n, [, qty]) => n + qty, 0);
    const cost = group.reduce((n, [, qty, price]) => n + qty * price, 0);
    sum += units >= 10 ? Math.ceil(cost * 85 / 100) : cost;
  }
  return sum;
}`,
	},
	"feature-rollover": {
		"meter.js": `function usage(readings) {
  const last = new Map();
  let used = 0;
  for (const [id, value] of readings) {
    used += (1000 + value - (last.get(id) ?? value)) % 1000;
    last.set(id, value);
  }
  return used;
}`,
	},
	"refactor-payout": {
		"payroll.js": `function payout(jobs) {
  let sum = 0;
  for (const [hours, rate] of jobs) {
    if (hours <= 0 || rate <= 0) continue;
    sum += (hours + Math.max(0, hours - 8)) * rate;
  }
  return sum;
}`,
	},
	"architecture-quote": {
		"quote.js": `function localTax(cents) { return Math.ceil(cents / 10); }
function quote(cents, tax = localTax) { return cents + tax(cents); }`,
	},
	"test-generation-cache": {
		"cases.json": JSON.stringify([
			{ ttl1: 1, gap: 2, ttl2: 5, delay: 1, expected: 2 },
			{ ttl1: 1, gap: 2, ttl2: 5, delay: 5, expected: 0 },
			{ ttl1: 5, gap: 1, ttl2: 0, delay: 0, expected: 0 },
		]),
	},
	"context-entitlements": {
		"credits.js": `function allowance(records) {
  return records.reduce((sum, [v, seats, bonus]) =>
    sum + (v === 1 ? seats * 10 + bonus : Math.min(40, seats * 6 + bonus)), 0);
}`,
	},
	"error-recovery-import": {
		"import.js": `function importTotal(rows) {
  return rows.filter(row => row.length === 2 && row.every(Number.isInteger) && row[0] >= 0)
    .reduce((sum, [qty, price]) => sum + qty * price, 0);
}`,
	},
	"multi-file-temperature": {
		"sender.js": "function encode(v, c) { return v === 1 ? c : c * 10 + 500; }",
		"receiver.js": "function decode(v, wire) { return v === 1 ? wire : (wire - 500) / 10; }",
	},
};

function workspace(id: string) {
	const task = tasks.find((entry) => entry.id === id);
	if (!task) throw new Error(`Missing fixture: ${id}`);
	return createWorkspace(task);
}

async function call(ws: Workspace, name: string, args: Record<string, string> = {}, signal?: AbortSignal) {
	const tool = ws.tools.find((entry) => entry.name === name);
	if (!tool) throw new Error(`Missing tool: ${name}`);
	// Workspace tools require no agent services; run without a live session.
	const ctx = {} as Parameters<typeof tool.execute>[4];
	const result = await tool.execute("trial", args, signal, undefined, ctx);
	expect(result.details).toEqual({});
	const [block] = result.content;
	if (result.content.length !== 1 || block.type !== "text") throw new Error("Expected one text result");
	return block.text;
}

describe("engineering fixtures", () => {
	it("publishes exactly the reference suite without private grading fields", () => {
		expect(tasks.map(({ id }) => id).sort()).toEqual(Object.keys(references).sort());
		for (const task of tasks) expect(Object.keys(task).sort()).toEqual(["files", "id", "prompt"]);
	});

	it.each(tasks)("$id rejects the starter without regression and accepts the reference", async ({ id }) => {
		const ws = workspace(id);
		expect(await ws.grade()).toEqual({ passed: false, regression: false });
		for (const [path, content] of Object.entries(references[id])) await call(ws, "write", { path, content });
		expect(await ws.grade()).toEqual({ passed: true, regression: false });
	});

	it.each([
		"const [[v, c]] = rows; return v === 1 ? c : c * 10 + 500;",
		"return (v, c) => v === 1 ? c : c * 10 + 500;",
		"const encode = 500;",
	])("requires a callable encode instead of %s", async (content) => {
		const ws = workspace("multi-file-temperature");
		await call(ws, "write", { path: "sender.js", content });
		await call(ws, "write", { path: "receiver.js", content: references["multi-file-temperature"]["receiver.js"] });
		expect(await call(ws, "test")).toMatch(/sender.js: .*FAIL\nreceiver.js: .*PASS/);
		expect(await ws.grade()).toEqual({ passed: false, regression: true });
	});

	it("rejects a visible-only discount without revealing hidden cases", async () => {
		const ws = workspace("feature-bulk");
		await call(ws, "write", {
			path: "cart.js",
			content: `function total(lines) {
  return lines.reduce((sum, [, qty, price]) => sum + Math.ceil(qty * price * (qty >= 10 ? 0.85 : 1)), 0);
}`,
		});
		expect(await call(ws, "test")).toBe("cart.js: [[1,10,10]] expected 85: PASS");
		expect(await ws.grade()).toEqual({ passed: false, regression: false });
	});

	it("rejects a correct quote total when the injected tax receives the wrong amount", async () => {
		const ws = workspace("architecture-quote");
		await call(ws, "write", {
			path: "quote.js",
			content: `function localTax(cents) { return Math.ceil(cents / 10); }
function quote(cents, tax) {
  return tax ? cents + tax(cents + 1) - 1 : cents + localTax(cents);
}`,
		});
		expect(await ws.grade()).toEqual({ passed: false, regression: false });
		expect(await call(ws, "test")).toMatch(/quote.js: .*FAIL/);
	});

	it("requires both adapters and flags loss of legacy decoding even when v2 passes", async () => {
		const ws = workspace("multi-file-temperature");
		await call(ws, "write", { path: "sender.js", content: references["multi-file-temperature"]["sender.js"] });
		expect(await ws.grade()).toEqual({ passed: false, regression: false });
		await call(ws, "write", {
			path: "receiver.js",
			content: "function decode(v, wire) { return (wire - 500) / 10; }",
		});
		expect(await call(ws, "test")).toMatch(/sender.js: .*PASS\nreceiver.js: .*PASS/);
		expect(await ws.grade()).toEqual({ passed: false, regression: true });
	});

	it("keeps cache mutants private and treats malformed submissions as regressions", async () => {
		const ws = workspace("test-generation-cache");
		expect(await call(ws, "test")).toBe("Visible controls passed");
		expect(await ws.grade()).toEqual({ passed: false, regression: false });
		for (const [content, report] of [
			["{", "invalid JSON, testing.controls"],
			["[]", "testing.accuracy, testing.controls"],
		]) {
			await call(ws, "write", { path: "cases.json", content });
			expect(await call(ws, "test")).toBe(report);
			expect(await ws.grade()).toEqual({ passed: false, regression: true });
		}
	});
});

describe("workspace isolation", () => {
	it("keeps literal edits local to one trial and leaves fresh workspaces unchanged", async () => {
		const first = workspace("bug-fix-peak");
		const second = workspace("bug-fix-peak");
		const path = "monitor.js";
		const original = await call(first, "read", { path });
		await call(first, "write", { path, content: "one two" });
		await call(first, "edit", { path, oldText: "two", newText: "$&" });
		expect(await call(first, "read", { path })).toBe("one $&");
		expect(await call(second, "read", { path })).toBe(original);
		expect(await call(workspace("bug-fix-peak"), "read", { path })).toBe(original);
	});

	it("exposes only fixture files and no grading tool", async () => {
		const ws = workspace("feature-bulk");
		expect(ws.tools.map(({ name }) => name).sort()).toEqual(["edit", "list", "read", "test", "write"]);
		for (const path of ["../package.json", "/cart.js", "monitor.js", "hidden.js"]) {
			await expect(call(ws, "read", { path })).rejects.toThrow(/Unknown file/);
			await expect(call(ws, "write", { path, content: "x" })).rejects.toThrow(/Unknown file/);
			await expect(call(ws, "edit", { path, oldText: "x", newText: "y" })).rejects.toThrow(/Unknown file/);
		}
		expect(await call(ws, "list")).toBe("cart.js");
	});

	it("rejects ambiguous, missing, oversized and cancelled changes atomically", async () => {
		const ws = workspace("feature-bulk");
		const path = "cart.js";
		const content = `xy${"z".repeat(4094)}`;
		await call(ws, "write", { path, content });
		for (const oldText of ["z", "missing"]) {
			await expect(call(ws, "edit", { path, oldText, newText: "" })).rejects.toThrow(/one exact match/);
		}
		await expect(call(ws, "edit", { path, oldText: "x", newText: "xx" })).rejects.toThrow(/4096/);
		await expect(call(ws, "write", { path, content: `${content}!` })).rejects.toThrow(/Invalid workspace arguments/);
		const signal = AbortSignal.abort(new Error("cancelled"));
		await expect(call(ws, "write", { path, content: "" }, signal)).rejects.toThrow("cancelled");
		await expect(ws.grade(signal)).rejects.toThrow("cancelled");
		expect(await call(ws, "read", { path })).toBe(content);
	});
});
