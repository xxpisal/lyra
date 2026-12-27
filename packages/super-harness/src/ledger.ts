/** Append-only factory cost ledger and monthly spend/token caps. */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface FactoryLedgerEntry {
	timestamp: string;
	task: string;
	issue?: number;
	branch: string;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
	durationMs: number;
	status: "pass" | "fail";
}

export interface FactoryMonthTotals {
	costUsd: number;
	tokens: number;
}

export function factoryLedgerPath(): string {
	const override = process.env.LYRA_LEDGER_PATH?.trim();
	return override || join(homedir(), ".lyra", "factory-ledger.jsonl");
}

export function readGitBranch(cwd: string): string {
	const result = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf-8" });
	return result.status === 0 ? result.stdout.trim() : "";
}

export function appendFactoryLedger(entry: FactoryLedgerEntry, path = factoryLedgerPath()): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf-8");
	} catch {
		// Ledger I/O must not fail the factory run.
	}
}

export function readFactoryLedger(path = factoryLedgerPath()): FactoryLedgerEntry[] {
	if (!existsSync(path)) return [];
	try {
		const entries: FactoryLedgerEntry[] = [];
		for (const line of readFileSync(path, "utf-8").split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed = parseLedgerEntry(JSON.parse(trimmed) as unknown);
				if (parsed) entries.push(parsed);
			} catch {
				// Skip malformed lines.
			}
		}
		return entries;
	} catch {
		return [];
	}
}

export function localMonthKey(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export function sumFactoryMonth(entries: readonly FactoryLedgerEntry[], now = new Date()): FactoryMonthTotals {
	const key = localMonthKey(now);
	let costUsd = 0;
	let tokens = 0;
	for (const entry of entries) {
		const stamped = new Date(entry.timestamp);
		if (Number.isNaN(stamped.getTime()) || localMonthKey(stamped) !== key) continue;
		costUsd += entry.costUsd;
		tokens += entry.inputTokens + entry.outputTokens;
	}
	return { costUsd, tokens };
}

export function monthlyFactoryCapMessage(now = new Date(), path = factoryLedgerPath()): string | undefined {
	const totals = sumFactoryMonth(readFactoryLedger(path), now);
	const budget = Number(process.env.LYRA_MONTHLY_BUDGET_USD);
	if (Number.isFinite(budget) && budget > 0 && totals.costUsd >= budget) {
		return `Monthly budget cap reached ($${totals.costUsd.toFixed(3)} >= $${budget.toFixed(2)}).`;
	}
	const maxTokens = Number(process.env.LYRA_MONTHLY_MAX_TOKENS);
	if (Number.isFinite(maxTokens) && maxTokens > 0 && totals.tokens >= maxTokens) {
		return `Monthly token cap reached (${totals.tokens} >= ${maxTokens}).`;
	}
	return undefined;
}

function parseLedgerEntry(raw: unknown): FactoryLedgerEntry | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const entry = raw as Record<string, unknown>;
	if (typeof entry.timestamp !== "string" || typeof entry.task !== "string") return undefined;
	if (typeof entry.branch !== "string" || (entry.status !== "pass" && entry.status !== "fail")) return undefined;
	if (typeof entry.inputTokens !== "number" || typeof entry.outputTokens !== "number") return undefined;
	if (typeof entry.costUsd !== "number" || typeof entry.durationMs !== "number") return undefined;
	return {
		timestamp: entry.timestamp,
		task: entry.task,
		...(typeof entry.issue === "number" ? { issue: entry.issue } : {}),
		branch: entry.branch,
		inputTokens: entry.inputTokens,
		outputTokens: entry.outputTokens,
		costUsd: entry.costUsd,
		durationMs: entry.durationMs,
		status: entry.status,
	};
}
