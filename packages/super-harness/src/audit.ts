/** Lightweight append-only security & resilience audit log (`.pi/audit.jsonl`). */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const AUDIT_RELATIVE_PATH = ".pi/audit.jsonl";

export type AuditEventKind =
	| "tool_blocked"
	| "secret_redacted"
	| "injection_flagged"
	| "provider_failover"
	| "checkpoint_undo"
	| "budget_exceeded";

export interface AuditEntry {
	timestamp: string;
	kind: AuditEventKind;
	harnessId: string;
	detail: string;
	toolName?: string;
}

/** Append a single security/resilience event to `<cwd>/.pi/audit.jsonl`. Never throws on I/O errors. */
export function appendAuditEntry(
	cwd: string,
	input: Omit<AuditEntry, "timestamp"> & { timestamp?: string },
): AuditEntry | undefined {
	const entry: AuditEntry = {
		timestamp: input.timestamp ?? new Date().toISOString(),
		kind: input.kind,
		harnessId: input.harnessId,
		detail: input.detail,
		...(input.toolName ? { toolName: input.toolName } : {}),
	};

	const filePath = join(cwd, AUDIT_RELATIVE_PATH);
	try {
		mkdirSync(dirname(filePath), { recursive: true });
		appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf-8");
		return entry;
	} catch {
		return undefined;
	}
}

/** Read up to the last `limit` audit entries from `<cwd>/.pi/audit.jsonl`. */
export function readAuditEntries(cwd: string, limit = 50): AuditEntry[] {
	const filePath = join(cwd, AUDIT_RELATIVE_PATH);
	if (!existsSync(filePath)) return [];
	try {
		const lines = readFileSync(filePath, "utf-8")
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
		const slice = lines.slice(Math.max(0, lines.length - limit));
		const entries: AuditEntry[] = [];
		for (const line of slice) {
			try {
				entries.push(JSON.parse(line) as AuditEntry);
			} catch {
				// Skip malformed lines.
			}
		}
		return entries;
	} catch {
		return [];
	}
}
