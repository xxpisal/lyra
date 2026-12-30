import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareHarnessAblation, formatHarnessAblation } from "../src/harness-ablation.ts";
import { checkLockedTestWrite, snapshotLockedTests, verifyLockedTestsUnchanged } from "../src/immutable-contracts.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("Immutable Behavioral Contracts (Who Checks the Tests?)", () => {
	it("blocks write/edit to locked test files and detects post-run modification or deletion", () => {
		const cwd = mkdtempSync(join(tmpdir(), "lyra-locked-tests-"));
		tempDirs.push(cwd);
		mkdirSync(join(cwd, "test"), { recursive: true });
		const testFile = join(cwd, "test", "auth.test.ts");
		writeFileSync(testFile, "expect(verifyToken('bad')).toBe(false);\n");

		const snapshot = snapshotLockedTests(cwd, ["test/auth.test.ts"]);

		// Gate 1 blocks editing locked test, allows editing src and reading test
		expect(checkLockedTestWrite(snapshot, "edit", "test/auth.test.ts")).toContain("Immutable Behavioral Contract");
		expect(checkLockedTestWrite(snapshot, "write", "src/auth.ts")).toBeUndefined();
		expect(checkLockedTestWrite(snapshot, "read", "test/auth.test.ts")).toBeUndefined();

		// Gate 2 passes when untouched
		expect(verifyLockedTestsUnchanged(snapshot)).toEqual({ ok: true, checked: 1 });

		// Gate 2 catches shell tampering (modified)
		writeFileSync(testFile, "expect(true).toBe(true);\n");
		expect(verifyLockedTestsUnchanged(snapshot)).toEqual({
			ok: false,
			tampered: [{ path: "test/auth.test.ts", reason: "modified" }],
		});

		// Gate 2 catches deletion
		unlinkSync(testFile);
		expect(verifyLockedTestsUnchanged(snapshot)).toEqual({
			ok: false,
			tampered: [{ path: "test/auth.test.ts", reason: "deleted" }],
		});
	});
});

describe("Shrink-the-Harness A/B Ablation Rule", () => {
	it("recommends keep when pass rate or takeovers improve, prune for dead scaffolding, inconclusive for small samples", () => {
		const keep = compareHarnessAblation(
			"compiler-context",
			{ label: "with", tasks: 20, passed: 18, avgCostUsd: 0.12, avgTurns: 4.0, manualTakeovers: 1 },
			{ label: "without", tasks: 20, passed: 15, avgCostUsd: 0.18, avgTurns: 6.5, manualTakeovers: 4 },
		);
		expect(keep.recommendation).toBe("keep");
		expect(formatHarnessAblation(keep)).toContain("KEEP");

		const prune = compareHarnessAblation(
			"verbose-cot-scaffolding",
			{ label: "with", tasks: 20, passed: 16, avgCostUsd: 0.25, avgTurns: 7.2, manualTakeovers: 3 },
			{ label: "without", tasks: 20, passed: 16, avgCostUsd: 0.14, avgTurns: 4.8, manualTakeovers: 3 },
		);
		expect(prune.recommendation).toBe("prune");
		expect(formatHarnessAblation(prune)).toContain("PRUNE");

		const small = compareHarnessAblation(
			"new-layer",
			{ label: "with", tasks: 3, passed: 3, avgCostUsd: 0.1, avgTurns: 3, manualTakeovers: 0 },
			{ label: "without", tasks: 3, passed: 2, avgCostUsd: 0.1, avgTurns: 3, manualTakeovers: 1 },
		);
		expect(small.recommendation).toBe("inconclusive");
	});
});
