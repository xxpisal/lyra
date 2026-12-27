import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isVerifyGateDisabled, runDetectedVerification } from "../src/factory.ts";

describe("zero-token verify gate", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "lyra-verify-gate-"));
		mkdirSync(dir, { recursive: true });
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("passes when detected shell checks exit 0", async () => {
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name: "verify-pass",
				scripts: { test: 'node -e "process.exit(0)"' },
			}),
		);
		const result = await runDetectedVerification(dir);
		expect(result.ran).toBe(true);
		expect(result.ok).toBe(true);
	});

	it("fails with a non-zero result and names the failed check", async () => {
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				name: "verify-fail",
				scripts: { test: 'node -e "process.exit(1)"' },
			}),
		);
		const result = await runDetectedVerification(dir);
		expect(result.ran).toBe(true);
		expect(result.ok).toBe(false);
		expect(result.detail).toMatch(/Verify gate failed: npm test/);
	});

	it("honors --no-verify-gate and LYRA_NO_VERIFY_GATE", () => {
		expect(isVerifyGateDisabled(["lyra", "factory", "--no-verify-gate", "task"])).toBe(true);
		expect(isVerifyGateDisabled(["lyra", "factory", "task"])).toBe(false);
	});
});
