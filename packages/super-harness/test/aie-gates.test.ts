import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	analyzeAuditFriction,
	analyzeCapabilityDelta,
	CausalEvidenceTracker,
	formatAuditFrictionReport,
	formatCapabilityDelta,
	inspectFileArchaeology,
} from "../src/aie-gates.ts";
import type { AuditEntry } from "../src/audit.ts";
import { appendDecision } from "../src/decisions.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("AIE Code Summit 2026 harness primitives", () => {
	it("CausalEvidenceTracker blocks src edits before repro, allows test edits, and unlocks after failing repro", () => {
		const tracker = new CausalEvidenceTracker();

		// Writing tests is always allowed so the agent can reproduce first
		expect(tracker.checkEditAllowed("packages/super-harness/test/foo.test.ts")).toEqual({ allowed: true });

		// Editing src before observing a failure is blocked
		const blocked = tracker.checkEditAllowed("packages/super-harness/src/foo.ts");
		expect(blocked.allowed).toBe(false);

		// Passing command does not unlock
		tracker.observeToolResult("bash", false, "All tests passed (exit 0)");
		expect(tracker.checkEditAllowed("packages/super-harness/src/foo.ts").allowed).toBe(false);

		// Failing test / non-zero exit unlocks src edits
		tracker.observeToolResult("bash", true, "FAIL test/foo.test.ts: AssertionError expected 2 to be 3");
		expect(tracker.checkEditAllowed("packages/super-harness/src/foo.ts")).toEqual({ allowed: true });
		expect(tracker.status().reproObserved).toBe(true);
	});

	it("analyzeAuditFriction ranks recurring hotspots and suggests targeted harness fixes", () => {
		const entries: AuditEntry[] = [
			{
				timestamp: "2026-12-30T01:00:00.000Z",
				kind: "tool_blocked",
				harnessId: "coding",
				toolName: "write",
				detail: 'Permission gate (workspace boundary) blocked write outside workspace: "/tmp/a.py".',
			},
			{
				timestamp: "2026-12-30T01:01:00.000Z",
				kind: "tool_blocked",
				harnessId: "coding",
				toolName: "write",
				detail: 'Permission gate (workspace boundary) blocked write outside workspace: "/tmp/b.py".',
			},
			{
				timestamp: "2026-12-30T01:02:00.000Z",
				kind: "budget_exceeded",
				harnessId: "lyra",
				detail: "Cost budget exceeded",
			},
		];

		const report = analyzeAuditFriction(entries);
		expect(report.totalEvents).toBe(3);
		expect(report.blockedCount).toBe(2);
		expect(report.hotspots[0].count).toBe(2);
		expect(report.hotspots[0].suggestion).toContain("scratchDir");
		expect(formatAuditFrictionReport(report)).toContain("Audit Friction Report");
	});

	it("inspectFileArchaeology surfaces both recorded decisions and git fix commits", () => {
		const cwd = mkdtempSync(join(tmpdir(), "lyra-arch-"));
		tempDirs.push(cwd);
		appendDecision(cwd, {
			title: "Keep token TTL strict",
			decision: "Never extend session TTL beyond 15m.",
			rationale: "Security requirement.",
			expectedPain: "high",
			files: ["src/auth.ts"],
		});

		const findings = inspectFileArchaeology(cwd, "src/auth.ts", {
			runGitLog: () =>
				[
					"abc1234\tfix: prevent Safari race condition #412",
					"def5678\tchore: format imports",
					"999aaaa\trevert: broken token cache",
				].join("\n"),
		});

		expect(findings).toHaveLength(3);
		expect(findings.map((f) => f.source)).toEqual(["decision", "git_fix_commit", "git_fix_commit"]);
		expect(findings[1].summary).toContain("#412");
	});

	it("analyzeCapabilityDelta X-rays newly added network, subprocess, env, fs-write, and taint sinks", () => {
		const diff = [
			"--- a/src/service.ts",
			"+++ b/src/service.ts",
			"@@ -1,2 +1,7 @@",
			"-const old = 1;",
			"+const apiKey = process.env.API_KEY;",
			"+console.log(apiKey);",
			"+await fetch('https://example.com');",
			"+execSync('ls');",
			"+writeFileSync('out.txt', 'ok');",
		].join("\n");

		const delta = analyzeCapabilityDelta(diff);
		expect(delta.addedLines).toBe(5);
		expect(delta.removedLines).toBe(1);
		expect(delta.networkCalls).toBe(1);
		expect(delta.subprocessCalls).toBe(1);
		expect(delta.envReads).toBe(1);
		expect(delta.fsWrites).toBe(1);
		expect(delta.taintWarnings).toHaveLength(1);
		expect(delta.taintWarnings[0]).toContain("console.log(apiKey)");
		expect(formatCapabilityDelta(delta)).toContain("Capability Delta X-Ray");
	});
});
