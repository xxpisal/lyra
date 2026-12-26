import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendAuditEntry, readAuditEntries } from "../src/audit.ts";
import { evaluatePermissionGate, isPathInsideWorkspace } from "../src/guardrails.ts";

describe("Wave 3 security hardening (path boundary + supply-chain + git hooks)", () => {
	let tempRoot: string;
	let workspace: string;
	let outsideDir: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "lyra-wave3-"));
		workspace = join(tempRoot, "workspace");
		outsideDir = join(tempRoot, "outside");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("enforces canonical workspace boundary including .. traversal and symlinks", () => {
		writeFileSync(join(outsideDir, "secret.txt"), "nope", "utf-8");
		symlinkSync(outsideDir, join(workspace, "escape-link"));

		expect(isPathInsideWorkspace("src/index.ts", workspace)).toBe(true);
		expect(isPathInsideWorkspace("..weird-but-inside.ts", workspace)).toBe(true);
		expect(isPathInsideWorkspace("../outside/secret.txt", workspace)).toBe(false);
		expect(isPathInsideWorkspace("escape-link/secret.txt", workspace)).toBe(false);

		const gate = { kind: "block_destructive" as const };
		expect(evaluatePermissionGate(gate, "write", { path: "src/ok.ts" }, workspace)).toBeUndefined();
		expect(evaluatePermissionGate(gate, "write", { path: "../outside/pwn.ts" }, workspace)).toContain(
			"workspace boundary",
		);
		expect(evaluatePermissionGate(gate, "edit", { path: "escape-link/secret.txt" }, workspace)).toContain(
			"workspace boundary",
		);
	});

	it("blocks git commit --no-verify and package installs without --ignore-scripts", () => {
		const gate = { kind: "block_destructive" as const };

		expect(evaluatePermissionGate(gate, "bash", { command: 'git commit --no-verify -m "skip"' })).toBeDefined();
		expect(evaluatePermissionGate(gate, "bash", { command: 'git commit -n -m "skip"' })).toBeDefined();
		expect(evaluatePermissionGate(gate, "bash", { command: 'git commit -m "normal"' })).toBeUndefined();

		expect(evaluatePermissionGate(gate, "bash", { command: "npm install express" })).toContain("supply-chain guard");
		expect(evaluatePermissionGate(gate, "bash", { command: "pnpm add zod" })).toContain("supply-chain guard");
		expect(evaluatePermissionGate(gate, "bash", { command: "npm install --ignore-scripts express" })).toBeUndefined();
		expect(evaluatePermissionGate(gate, "bash", { command: "npm ci --ignore-scripts" })).toBeUndefined();
	});

	it("appends and reads structured security audit entries in .pi/audit.jsonl", () => {
		appendAuditEntry(workspace, {
			kind: "tool_blocked",
			harnessId: "coding",
			toolName: "bash",
			detail: "blocked npm install without --ignore-scripts",
		});
		appendAuditEntry(workspace, {
			kind: "secret_redacted",
			harnessId: "lyra",
			toolName: "read",
			detail: "anthropic-key",
		});
		appendAuditEntry(workspace, {
			kind: "provider_failover",
			harnessId: "lyra",
			detail: "anthropic -> openai/gpt-5.4",
		});

		const all = readAuditEntries(workspace);
		expect(all).toHaveLength(3);
		expect(all[0].kind).toBe("tool_blocked");
		expect(all[1].kind).toBe("secret_redacted");
		expect(all[2].kind).toBe("provider_failover");

		const lastTwo = readAuditEntries(workspace, 2);
		expect(lastTwo).toHaveLength(2);
		expect(lastTwo[0].kind).toBe("secret_redacted");
	});
});
