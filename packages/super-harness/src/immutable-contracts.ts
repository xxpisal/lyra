// AIE 2026 "Who Checks the Tests?": immutable behavioral contract locks preventing coding workers from weakening tests.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

export interface LockedTestSnapshot {
	cwd: string;
	/** Map of repo-relative locked test paths -> SHA-256 hex digest of their approved contents. */
	digests: ReadonlyMap<string, string>;
}

export type TestTamperReport =
	| { ok: true; checked: number }
	| { ok: false; tampered: Array<{ path: string; reason: "modified" | "deleted" }> };

function sha256File(absPath: string): string {
	return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

/** Snapshot approved behavioral test files before a coding or fix round so workers cannot weaken them. */
export function snapshotLockedTests(cwd: string, filePaths: readonly string[]): LockedTestSnapshot {
	const digests = new Map<string, string>();
	for (const raw of filePaths) {
		const abs = resolve(cwd, raw);
		if (!existsSync(abs)) {
			throw new Error(`Cannot lock missing behavioral test file: "${raw}"`);
		}
		const rel = relative(cwd, abs);
		digests.set(rel, sha256File(abs));
	}
	return { cwd, digests };
}

/** Pre-tool Gate 1 check: block any `write` or `edit` targeting a locked behavioral test file. */
export function checkLockedTestWrite(
	snapshot: LockedTestSnapshot,
	toolName: string,
	targetPath: string,
): string | undefined {
	if (toolName !== "write" && toolName !== "edit") return undefined;
	if (!targetPath.trim()) return undefined;
	const rel = relative(snapshot.cwd, resolve(snapshot.cwd, targetPath));
	if (snapshot.digests.has(rel)) {
		return `Immutable Behavioral Contract blocked ${toolName} on locked test "${rel}". Fix the implementation instead of weakening the test.`;
	}
	return undefined;
}

/** Post-run Gate 2 check: verify no locked test file was modified or deleted (even via shell commands). */
export function verifyLockedTestsUnchanged(snapshot: LockedTestSnapshot): TestTamperReport {
	const tampered: Array<{ path: string; reason: "modified" | "deleted" }> = [];
	for (const [rel, expectedDigest] of snapshot.digests) {
		const abs = resolve(snapshot.cwd, rel);
		if (!existsSync(abs)) {
			tampered.push({ path: rel, reason: "deleted" });
			continue;
		}
		if (sha256File(abs) !== expectedDigest) {
			tampered.push({ path: rel, reason: "modified" });
		}
	}
	if (tampered.length > 0) return { ok: false, tampered };
	return { ok: true, checked: snapshot.digests.size };
}
