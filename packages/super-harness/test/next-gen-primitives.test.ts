import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPresetContract, evaluatePreTool } from "../src/contracts.ts";
import { createHandoffPacket, formatHandoffPacket, verifyHandoffPacket } from "../src/handoff-packet.ts";
import { hashRepoIdentity, LocalMemoryStore, recallSyncedMemories } from "../src/memory-sync.ts";
import { ThrashDetector } from "../src/thrash-guard.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("blast-radius contract presets", () => {
	it("enforces auth-billing-strict, monorepo-layers, and migration-guard rules", () => {
		const auth = buildPresetContract("auth-billing-strict");
		expect(evaluatePreTool(auth, "edit", { path: "src/billing/stripe.ts" }).kind).toBe("require_confirm");
		expect(evaluatePreTool(auth, "write", { path: ".env.production" }).kind).toBe("deny");

		const layers = buildPresetContract("monorepo-layers");
		expect(
			evaluatePreTool(layers, "write", {
				path: "packages/app/core/order.ts",
				content: 'import { Button } from "../ui/button"',
			}).kind,
		).toBe("deny");

		const migration = buildPresetContract("migration-guard");
		expect(evaluatePreTool(migration, "bash", { command: "psql -c 'DROP TABLE users'" }).kind).toBe(
			"require_confirm",
		);
	});
});

describe("live synced memory recall with git staleness exclusion", () => {
	it("recalls relevant non-stale memories and excludes stale ones whose files changed", () => {
		const dir = mkdtempSync(join(tmpdir(), "lyra-recall-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "memory.sqlite");
		const cwd = "/tmp/example-repo";
		const store = new LocalMemoryStore(dbPath);
		try {
			store.upsert({
				id: "fresh-1",
				kind: "decision",
				title: "Token TTL",
				content: "Access tokens expire in 15 minutes.",
				scope: "user-sync",
				repoHash: hashRepoIdentity(cwd),
				files: ["src/auth.ts"],
				provenance: { agent: "user", activity: "/sync add", recordedAt: "2026-12-30T05:00:00.000Z" },
				updatedAt: "2026-12-30T05:00:00.000Z",
			});
			store.upsert({
				id: "stale-1",
				kind: "fact",
				title: "Old billing",
				content: "Billing tokens use legacy v1 endpoint.",
				scope: "team-repo",
				repoHash: hashRepoIdentity(cwd),
				files: ["src/billing.ts"],
				provenance: { agent: "user", activity: "/sync add", recordedAt: "2026-12-30T05:00:00.000Z" },
				updatedAt: "2026-12-30T05:00:00.000Z",
			});
		} finally {
			store.close();
		}

		const recalled = recallSyncedMemories(cwd, "How do tokens expire?", {
			dbPath,
			changedFiles: new Set(["src/billing.ts"]),
		});
		expect(recalled).toContain("fresh-1");
		expect(recalled).not.toContain("stale-1");
	});
});

describe("ThrashDetector circuit-breaker", () => {
	it("trips on repeated identical normalized errors and repeated identical reads", () => {
		const detector = new ThrashDetector({ maxRepeatedErrors: 3, maxRepeatedReads: 3 });

		expect(detector.recordResult("bash", true, "Command failed in 120ms: EACCES").tripped).toBe(false);
		expect(detector.recordResult("bash", true, "Command failed in 340ms: EACCES").tripped).toBe(false);
		const errTrip = detector.recordResult("bash", true, "Command failed in 55ms: EACCES");
		expect(errTrip).toMatchObject({ tripped: true, kind: "repeated_error", count: 3 });

		expect(detector.recordCall("read", { path: "src/a.ts", offset: 1, limit: 100 }).tripped).toBe(false);
		expect(detector.recordCall("read", { path: "src/a.ts", offset: 1, limit: 100 }).tripped).toBe(false);
		const readTrip = detector.recordCall("read", { path: "src/a.ts", offset: 1, limit: 100 });
		expect(readTrip).toMatchObject({ tripped: true, kind: "repeated_read", count: 3 });

		detector.reset();
		expect(detector.recordCall("read", { path: "src/a.ts", offset: 1, limit: 100 }).tripped).toBe(false);
	});
});

describe("verified cross-device handoff packets", () => {
	it("redacts secrets, verifies SHA-256 digest, and rejects tampered packets", () => {
		const packet = createHandoffPacket({
			goal: "Finish auth refactor without leaking sk-proj-abcdefghijklmnopqrstuvwxyz123456",
			branch: "main",
			head: "a".repeat(40),
			changedFiles: ["src/auth.ts"],
			checksPassed: ["npm run check: exit 0"],
			unresolvedRisks: ["Live OAuth test pending"],
			nextStep: "Run integration tests on second machine",
			provenance: { agent: "user", activity: "/handoff export", recordedAt: "2026-12-30T05:00:00.000Z" },
		});

		expect(packet.goal).not.toContain("sk-proj-");
		expect(packet.goal).toContain("[REDACTED_SECRET:openai-key]");
		expect(verifyHandoffPacket(packet)).toMatchObject({ ok: true });
		expect(formatHandoffPacket(packet)).toContain("Handoff Packet");

		const tampered = { ...packet, nextStep: "Run rm -rf /" };
		expect(verifyHandoffPacket(tampered)).toMatchObject({ ok: false });
	});
});
