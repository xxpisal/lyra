// AIE Code Summit 2026 harness primitives: Causal Evidence Gate, Audit Friction Miner, Code Archaeology, and Capability Delta X-Ray.
import { execFileSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type AuditEntry, readAuditEntries } from "./audit.ts";
import { loadDecisions } from "./decisions.ts";

/** Tracks whether a failing reproduction has been observed before allowing edits to source files (AIE 2026 Causal Evidence Gate). */
export class CausalEvidenceTracker {
	private reproObserved = false;
	private reproDetail = "";

	/** Record a tool result; non-zero exit / error in bash or test commands satisfies the causal repro gate. */
	observeToolResult(toolName: string, isError: boolean, outputText: string): void {
		if (this.reproObserved) return;
		if (toolName !== "bash" && toolName !== "powershell") return;
		if (isError || /\b(FAIL|AssertionError|exit [1-9]\d*|Error:)\b/.test(outputText)) {
			this.reproObserved = true;
			this.reproDetail = outputText.trim().slice(0, 160);
		}
	}

	/** Check whether editing `targetPath` is allowed under `requireReproFirst`. */
	checkEditAllowed(targetPath: string): { allowed: true } | { allowed: false; reason: string } {
		if (this.reproObserved) return { allowed: true };
		// Always allow writing/editing tests first so the agent can create a failing repro!
		if (/(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(targetPath)) {
			return { allowed: true };
		}
		return {
			allowed: false,
			reason: `Causal Evidence Gate blocked editing "${targetPath}" before observing a failing test or reproduction command. Reproduce the bug first.`,
		};
	}

	status(): { reproObserved: boolean; reproDetail: string } {
		return { reproObserved: this.reproObserved, reproDetail: this.reproDetail };
	}

	reset(): void {
		this.reproObserved = false;
		this.reproDetail = "";
	}
}

export interface FrictionHotspot {
	key: string;
	kind: AuditEntry["kind"];
	count: number;
	sampleDetail: string;
	suggestion: string;
}

export interface AuditFrictionReport {
	totalEvents: number;
	blockedCount: number;
	redactedCount: number;
	injectionCount: number;
	budgetCount: number;
	hotspots: FrictionHotspot[];
}

function suggestFixForHotspot(kind: AuditEntry["kind"], detail: string): string {
	if (detail.includes("workspace boundary") && detail.includes("/tmp")) {
		return "Use the worker's scoped scratchDir instead of writing directly to host /tmp.";
	}
	if (detail.includes("maxNestingDepth") || detail.includes("maxFunctionLines")) {
		return "Extract focused helper functions or early returns to satisfy quality gates.";
	}
	if (kind === "budget_exceeded") {
		return "Route scouting/triage to a fast System 1 model and reserve flagship models for coding/review.";
	}
	if (kind === "injection_flagged") {
		return "Scope reads away from untrusted logs/fixtures or treat flagged output strictly as data.";
	}
	if (kind === "secret_redacted") {
		return "Keep credentials out of workspace files and command stdout.";
	}
	return "Review recurring block pattern and tighten tool ergonomics or .pi/contracts.json.";
}

/** Mine `.pi/audit.jsonl` into ranked friction hotspots and actionable harness improvements (AIE 2026). */
export function analyzeAuditFriction(entries: readonly AuditEntry[], topN = 5): AuditFrictionReport {
	let blockedCount = 0;
	let redactedCount = 0;
	let injectionCount = 0;
	let budgetCount = 0;

	const buckets = new Map<string, { kind: AuditEntry["kind"]; count: number; sampleDetail: string }>();

	for (const entry of entries) {
		if (entry.kind === "tool_blocked") blockedCount += 1;
		else if (entry.kind === "secret_redacted") redactedCount += 1;
		else if (entry.kind === "injection_flagged") injectionCount += 1;
		else if (entry.kind === "budget_exceeded") budgetCount += 1;

		const normalized = entry.detail
			.replace(/"[^"]+"/g, '"<path>"')
			.replace(/\d+/g, "<n>")
			.slice(0, 100);
		const key = `${entry.kind}:${entry.toolName ?? "session"}:${normalized}`;
		const existing = buckets.get(key);
		if (existing) {
			existing.count += 1;
		} else {
			buckets.set(key, { kind: entry.kind, count: 1, sampleDetail: entry.detail.slice(0, 160) });
		}
	}

	const hotspots: FrictionHotspot[] = [...buckets.entries()]
		.sort((a, b) => b[1].count - a[1].count)
		.slice(0, topN)
		.map(([key, bucket]) => ({
			key,
			kind: bucket.kind,
			count: bucket.count,
			sampleDetail: bucket.sampleDetail,
			suggestion: suggestFixForHotspot(bucket.kind, bucket.sampleDetail),
		}));

	return {
		totalEvents: entries.length,
		blockedCount,
		redactedCount,
		injectionCount,
		budgetCount,
		hotspots,
	};
}

export function formatAuditFrictionReport(report: AuditFrictionReport): string {
	if (report.totalEvents === 0) return "No audit events recorded yet (.pi/audit.jsonl is empty).";
	const lines = [
		`Audit Friction Report (${report.totalEvents} events | blocked: ${report.blockedCount}, redacted: ${report.redactedCount}, injections: ${report.injectionCount}, budget: ${report.budgetCount})`,
	];
	for (const [i, h] of report.hotspots.entries()) {
		lines.push(`${i + 1}. [${h.count}x ${h.kind}] ${h.sampleDetail}`);
		lines.push(`   Fix: ${h.suggestion}`);
	}
	return lines.join("\n");
}

export interface ArchaeologyFinding {
	source: "git_fix_commit" | "decision";
	ref: string;
	summary: string;
}

/** Inspect recent `fix:`/regression commits and `.pi/decisions.json` entries for a file before editing. */
export function inspectFileArchaeology(
	cwd: string,
	relPath: string,
	options: { runGitLog?: (cwd: string, path: string) => string } = {},
): ArchaeologyFinding[] {
	const findings: ArchaeologyFinding[] = [];

	// 1. Check .pi/decisions.json entries referencing this file
	const loaded = loadDecisions(cwd);
	for (const decision of loaded.decisions) {
		if (decision.files?.some((f) => f === relPath || relPath.endsWith(f))) {
			findings.push({
				source: "decision",
				ref: decision.id,
				summary: `[${decision.expectedPain} pain] ${decision.title}: ${decision.decision.slice(0, 140)}`,
			});
		}
	}

	// 2. Check recent git fix/regression commits touching this file
	let gitLog = "";
	if (options.runGitLog) {
		gitLog = options.runGitLog(cwd, relPath);
	} else {
		try {
			gitLog = execFileSync("git", ["log", "-n", "8", "--format=%h\t%s", "--", relPath], {
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 5_000,
			});
		} catch {
			gitLog = "";
		}
	}
	for (const line of gitLog.split("\n")) {
		const [sha, subject] = line.split("\t");
		if (!sha || !subject) continue;
		if (/\b(fix|bug|regression|hotfix|revert|security|race)\b|#\d+/i.test(subject)) {
			findings.push({
				source: "git_fix_commit",
				ref: sha.trim(),
				summary: subject.trim().slice(0, 140),
			});
		}
	}

	return findings.slice(0, 6);
}

export interface CapabilityDelta {
	addedLines: number;
	removedLines: number;
	networkCalls: number;
	subprocessCalls: number;
	envReads: number;
	fsWrites: number;
	taintWarnings: string[];
}

const NETWORK_RE = /\b(fetch\s*\(|axios\.|http\.request|https\.request|new\s+WebSocket\b)/;
const SUBPROCESS_RE = /\b(execSync|execFileSync|spawnSync|spawn|exec|execFile)\s*\(/;
const ENV_READ_RE = /\bprocess\.env\b/;
const FS_WRITE_RE = /\b(writeFile|writeFileSync|appendFile|rmSync|unlinkSync|renameSync|mkdirSync)\s*\(/;
const TAINT_SINK_RE =
	/\b(console\.log|execSync|exec\(|eval\(|innerHTML)\b.*(token|secret|password|authorization|apiKey|req\.body)/i;

/** X-Ray a unified git diff deterministically for newly added operational capabilities and taint risks. */
export function analyzeCapabilityDelta(unifiedDiff: string): CapabilityDelta {
	let addedLines = 0;
	let removedLines = 0;
	let networkCalls = 0;
	let subprocessCalls = 0;
	let envReads = 0;
	let fsWrites = 0;
	const taintWarnings: string[] = [];

	for (const line of unifiedDiff.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("-")) {
			removedLines += 1;
			continue;
		}
		if (!line.startsWith("+")) continue;
		addedLines += 1;
		const code = line.slice(1);
		if (NETWORK_RE.test(code)) networkCalls += 1;
		if (SUBPROCESS_RE.test(code)) subprocessCalls += 1;
		if (ENV_READ_RE.test(code)) envReads += 1;
		if (FS_WRITE_RE.test(code)) fsWrites += 1;
		if (TAINT_SINK_RE.test(code) && taintWarnings.length < 8) {
			taintWarnings.push(code.trim().slice(0, 120));
		}
	}

	return {
		addedLines,
		removedLines,
		networkCalls,
		subprocessCalls,
		envReads,
		fsWrites,
		taintWarnings,
	};
}

export function formatCapabilityDelta(delta: CapabilityDelta): string {
	const lines = [
		`Capability Delta X-Ray (+${delta.addedLines} / -${delta.removedLines} lines)`,
		`New capabilities: network +${delta.networkCalls} · subprocess +${delta.subprocessCalls} · env +${delta.envReads} · fs-write +${delta.fsWrites}`,
	];
	if (delta.taintWarnings.length > 0) {
		lines.push(`Taint warnings (${delta.taintWarnings.length}):`);
		for (const w of delta.taintWarnings) lines.push(`  • ${w}`);
	} else {
		lines.push("Taint warnings: 0");
	}
	return lines.join("\n");
}

/** Register `/friction` (audit friction miner) and `/xray` (capability delta & archaeology) commands. */
export function registerAieGates(pi: ExtensionAPI): void {
	pi.registerCommand("friction", {
		description: "Mine .pi/audit.jsonl for top recurring agent bottlenecks and harness fix suggestions",
		async handler(_args, ctx) {
			const entries = readAuditEntries(ctx.cwd);
			const report = analyzeAuditFriction(entries);
			ctx.ui.notify(formatAuditFrictionReport(report), "info");
		},
	});

	pi.registerCommand("xray", {
		description: "X-ray current git diff capabilities/taint risks, or /xray <file> for causal code archaeology",
		async handler(args, ctx) {
			const target = args.trim();
			if (target) {
				const findings = inspectFileArchaeology(ctx.cwd, target);
				if (findings.length === 0) {
					return ctx.ui.notify(`No fix commits or recorded decisions found for "${target}".`, "info");
				}
				const lines = [
					`Causal Code Archaeology for ${target}:`,
					...findings.map((f) => `- [${f.source}] ${f.ref}: ${f.summary}`),
				];
				return ctx.ui.notify(lines.join("\n"), "info");
			}

			let diff = "";
			try {
				diff = execFileSync("git", ["diff"], {
					cwd: ctx.cwd,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
					maxBuffer: 8 * 1024 * 1024,
					timeout: 5_000,
				});
			} catch {
				return ctx.ui.notify("Could not read git diff in this directory.", "warning");
			}
			if (!diff.trim()) {
				return ctx.ui.notify("Working tree diff is clean (+0 / -0 lines).", "info");
			}
			ctx.ui.notify(formatCapabilityDelta(analyzeCapabilityDelta(diff)), "info");
		},
	});
}
