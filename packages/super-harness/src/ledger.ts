/** Append-only factory cost ledger and monthly spend/token caps. */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
	/** Worker reports only; status does not imply a passing project gate. */
	verification?: "unverified";
}

export interface FactoryMonthTotals {
	costUsd: number;
	tokens: number;
}

export function factoryLedgerPath(): string {
	const override = process.env.LYRA_LEDGER_PATH?.trim();
	return override || join(homedir(), ".lyra", "factory-ledger.jsonl");
}

export function factoryBudgetPath(): string {
	const override = process.env.LYRA_BUDGET_PATH?.trim();
	return override || join(homedir(), ".lyra", "budget.json");
}

function parsePositiveUsd(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	const parsed = Number(raw.trim().replace(/^\$/, ""));
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function formatUsdCap(budget: number): string {
	return budget % 1 === 0 ? budget.toFixed(0) : budget.toFixed(2);
}

/** Saved monthly USD cap from `~/.lyra/budget.json`, if the user set one. */
export function readSavedMonthlyBudgetUsd(path = factoryBudgetPath()): number | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
		if (!parsed || typeof parsed !== "object") return undefined;
		const monthlyUsd = (parsed as { monthlyUsd?: unknown }).monthlyUsd;
		return typeof monthlyUsd === "number" && Number.isFinite(monthlyUsd) && monthlyUsd > 0 ? monthlyUsd : undefined;
	} catch {
		return undefined;
	}
}

/** Persist or clear the saved monthly USD cap. */
export function writeSavedMonthlyBudgetUsd(usd: number | undefined, path = factoryBudgetPath()): void {
	mkdirSync(dirname(path), { recursive: true });
	const body = usd === undefined ? "{}\n" : `${JSON.stringify({ monthlyUsd: usd })}\n`;
	writeFileSync(path, body, "utf-8");
}

/**
 * Effective monthly USD cap.
 * Precedence: CLI `--monthly-budget` > `LYRA_MONTHLY_BUDGET_USD` > saved user config > uncapped.
 */
export function resolveMonthlyBudgetUsd(): number | undefined {
	const cli = parsePositiveUsd(process.env.LYRA_MONTHLY_BUDGET_CLI);
	if (cli !== undefined) return cli;
	const env = parsePositiveUsd(process.env.LYRA_MONTHLY_BUDGET_USD);
	if (env !== undefined) return env;
	return readSavedMonthlyBudgetUsd();
}

export interface MonthlyBudgetCliParse {
	args: string[];
	usd?: number;
	error?: string;
}

/** Pull `--monthly-budget <usd>` out of CLI args and record it as the per-run override. */
export function takeMonthlyBudgetCliArg(args: readonly string[]): MonthlyBudgetCliParse {
	const rest: string[] = [];
	let usd: number | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--monthly-budget") {
			const parsed = parsePositiveUsd(args[i + 1]);
			if (parsed === undefined) {
				return { args: [...args], error: "Usage: lyra factory --monthly-budget <usd>" };
			}
			usd = parsed;
			i += 1;
			continue;
		}
		if (arg.startsWith("--monthly-budget=")) {
			const parsed = parsePositiveUsd(arg.slice("--monthly-budget=".length));
			if (parsed === undefined) {
				return { args: [...args], error: "Usage: lyra factory --monthly-budget <usd>" };
			}
			usd = parsed;
			continue;
		}
		rest.push(arg);
	}
	return usd === undefined ? { args: rest } : { args: rest, usd };
}

export function applyMonthlyBudgetCliArg(args: readonly string[]): MonthlyBudgetCliParse {
	const parsed = takeMonthlyBudgetCliArg(args);
	if (parsed.usd !== undefined) process.env.LYRA_MONTHLY_BUDGET_CLI = String(parsed.usd);
	return parsed;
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

function formatCompactCount(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10000) return `${(count / 1000).toFixed(1)}K`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}K`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

/** Compact calendar-month spend for the TUI status strip. Empty ledger and no caps return undefined. */
export function formatFactoryMonthReadout(now = new Date(), path = factoryLedgerPath()): string | undefined {
	const totals = sumFactoryMonth(readFactoryLedger(path), now);
	const budget = resolveMonthlyBudgetUsd();
	const maxTokens = Number(process.env.LYRA_MONTHLY_MAX_TOKENS);
	const hasBudget = budget !== undefined;
	const hasTokenCap = Number.isFinite(maxTokens) && maxTokens > 0;
	if (totals.costUsd <= 0 && totals.tokens <= 0 && !hasBudget && !hasTokenCap) return undefined;

	const parts: string[] = [];
	if (hasTokenCap) parts.push(`${formatCompactCount(totals.tokens)} / ${formatCompactCount(maxTokens)}`);
	if (budget !== undefined) parts.push(`$${totals.costUsd.toFixed(2)}/$${formatUsdCap(budget)}`);
	else if (totals.costUsd > 0) parts.push(`$${totals.costUsd.toFixed(2)}`);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function monthlyFactoryCapMessage(now = new Date(), path = factoryLedgerPath()): string | undefined {
	const totals = sumFactoryMonth(readFactoryLedger(path), now);
	const budget = resolveMonthlyBudgetUsd();
	if (budget !== undefined && totals.costUsd >= budget) {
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
		...(entry.verification === "unverified" ? { verification: entry.verification } : {}),
	};
}
