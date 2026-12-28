import { spawn } from "node:child_process";
import { detectProjectVerification } from "./verify-detect.ts";

export const DEFAULT_FACTORY_MAX_FIX_ROUNDS = 2;

const VALUE_FLAGS = new Set([
	"--mode",
	"--model",
	"--provider",
	"--thinking",
	"--api-key",
	"--tools",
	"-t",
	"--session",
	"--session-id",
	"--session-dir",
	"--agent-dir",
	"--name",
	"-n",
	"--monthly-budget",
]);

export type FactoryCheck = "pass" | "fail";

export interface FactoryRun {
	maxFixRounds: number;
	codingCalls: number;
	fixRounds: number;
	lastVerify?: FactoryCheck;
	lastReview?: "approve" | "request_changes";
	stopped?: "budget" | "tokens" | "fix-cap" | "error";
	summary: string;
}

export function parseFactoryMaxFixRounds(raw: string | undefined): number {
	const parsed = Number(raw);
	return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_FACTORY_MAX_FIX_ROUNDS;
}

export function readFactoryMaxFixRounds(): number {
	return parseFactoryMaxFixRounds(process.env.LYRA_FACTORY_MAX_FIX_ROUNDS);
}

export function startFactoryRun(maxFixRounds = readFactoryMaxFixRounds()): FactoryRun {
	return {
		maxFixRounds,
		codingCalls: 0,
		fixRounds: 0,
		summary: "",
	};
}

export function buildFactoryPrompt(task: string, maxFixRounds: number): string {
	return [
		"Execute this task using Lyra's **Software Factory backpressure loop**:",
		"1. `scout` (`research`): inspect existing code, prior art, and hard-to-reverse decisions (schemas, public APIs, module boundaries). Record any high-pain architectural decision with `record_decision`.",
		"2. `implement` (`coding`): build cleanly as codebase owner — reuse existing utilities, merge duplicates, avoid deep nesting or workarounds.",
		"3. **Backpressure** (in parallel): run `verify` (build, lint, typecheck, tests) AND `reviewer` (agentic code review for abstraction health, duplication, and reader clarity).",
		`4. If \`verify\` fails or \`reviewer\` returns \`request_changes\`, loop back to \`coding\` to fix and re-run backpressure, for at most ${maxFixRounds} fix rounds. If checks still fail after that cap, stop and report an unverified summary.`,
		"5. Present a concise, high-signal summary (outcomes, files touched, verification evidence).",
		"",
		`Task: ${task}`,
	].join("\n");
}

function looksFailed(text: string): boolean {
	return /\b(fail(?:ed|ure|s)?|error|errors|request_changes)\b/i.test(text);
}

export function recordFactoryHarnessResult(run: FactoryRun, harnessId: string, output: string): void {
	if (harnessId === "coding") {
		if (run.codingCalls > 0) run.fixRounds += 1;
		run.codingCalls += 1;
		return;
	}
	if (harnessId === "verify") {
		run.lastVerify = looksFailed(output) ? "fail" : "pass";
		return;
	}
	if (harnessId === "reviewer") {
		if (/verdict="request_changes"/.test(output) || looksFailed(output)) {
			run.lastReview = "request_changes";
		} else if (/verdict="approve"/.test(output)) {
			run.lastReview = "approve";
		}
	}
}

export function unverifiedFactorySummary(detail: string): string {
	return `Unverified: ${detail} Partial output is not a completed or verified result.`;
}

export function shouldBlockFactoryFix(run: FactoryRun): boolean {
	if (run.codingCalls === 0) return false;
	if (run.fixRounds < run.maxFixRounds) return false;
	const blocked = run.lastVerify === "fail" || run.lastReview === "request_changes" || run.lastVerify === undefined;
	if (blocked && !run.summary) {
		run.summary = unverifiedFactorySummary(`factory fix-round cap reached (${run.fixRounds}/${run.maxFixRounds}).`);
		run.stopped = "fix-cap";
	}
	return blocked;
}

export function markFactoryStopped(run: FactoryRun, reason: NonNullable<FactoryRun["stopped"]>, summary: string): void {
	run.stopped = reason;
	run.summary = summary;
}

export function factoryHeadlessExitCode(run: FactoryRun, projectVerify?: { ran: boolean; ok: boolean }): number {
	if (run.stopped) return 1;
	if (projectVerify?.ran) {
		return projectVerify.ok && run.lastReview !== "request_changes" ? 0 : 1;
	}
	if (run.lastVerify === "pass" && run.lastReview !== "request_changes") return 0;
	return 1;
}

export function isVerifyGateDisabled(args: readonly string[] = process.argv): boolean {
	if (process.env.LYRA_NO_VERIFY_GATE === "1" || process.env.LYRA_NO_VERIFY_GATE === "true") return true;
	return args.includes("--no-verify-gate");
}

function runShellCommand(command: string, cwd: string): Promise<{ code: number; detail: string }> {
	return new Promise((resolve) => {
		const child = spawn(command, { cwd, shell: true, stdio: "inherit", timeout: 120_000 });
		child.on("error", (error) => {
			resolve({ code: 1, detail: error.message });
		});
		child.on("close", (code) => {
			resolve({ code: code ?? 1, detail: code === 0 ? "" : `exit ${code ?? 1}` });
		});
	});
}

export async function runDetectedVerification(cwd: string): Promise<{ ran: boolean; ok: boolean; detail: string }> {
	const commands = detectProjectVerification(cwd);
	if (commands.length === 0) return { ran: false, ok: false, detail: "no detected verification commands" };
	for (const entry of commands) {
		console.error(`Verify gate: ${entry.command}`);
		const result = await runShellCommand(entry.command, cwd);
		if (result.code !== 0) {
			const detail = `Verify gate failed: ${entry.command} (${result.detail})`;
			console.error(detail);
			return { ran: true, ok: false, detail };
		}
	}
	console.error("Verify gate passed.");
	return { ran: true, ok: true, detail: "verification passed" };
}

function findFactoryCommandIndex(args: readonly string[]): number {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "factory") return i;
		if (arg.startsWith("-")) {
			if (!arg.includes("=") && VALUE_FLAGS.has(arg) && args[i + 1] && !args[i + 1].startsWith("-")) i += 1;
			continue;
		}
		return -1;
	}
	return -1;
}

/** Rewrite `lyra factory <task>` into a headless `/factory` print-mode invocation. */
export function rewriteFactoryCliArgs(args: readonly string[]): string[] {
	const factoryIndex = findFactoryCommandIndex(args);
	if (factoryIndex < 0) return [...args];

	const before: string[] = [];
	for (let i = 0; i < factoryIndex; i++) {
		const arg = args[i];
		if (arg === "--no-verify-gate" || arg === "--dry-run") continue;
		if (arg === "--monthly-budget") {
			i += 1;
			continue;
		}
		if (arg.startsWith("--monthly-budget=")) continue;
		before.push(arg);
	}
	const after = args.slice(factoryIndex + 1);
	const flags: string[] = [];
	const taskParts: string[] = [];
	for (let i = 0; i < after.length; i++) {
		const arg = after[i];
		if (arg === "--no-verify-gate" || arg === "--dry-run") continue;
		if (arg === "--monthly-budget") {
			i += 1;
			continue;
		}
		if (arg.startsWith("--monthly-budget=")) continue;
		if (arg === "--issue") {
			i += 1;
			continue;
		}
		if (arg.startsWith("--issue=")) continue;
		if (arg.startsWith("-")) {
			flags.push(arg);
			if (!arg.includes("=") && VALUE_FLAGS.has(arg) && after[i + 1] && !after[i + 1].startsWith("-")) {
				flags.push(after[++i]);
			}
			continue;
		}
		taskParts.push(arg);
	}

	const next = [...before, ...flags];
	if (!next.includes("-p") && !next.includes("--print")) next.push("-p");
	const task = taskParts.join(" ").trim();
	if (task) next.push(`/factory ${task}`);
	return next;
}

export function isFastFallbackDisabled(): boolean {
	const flag = process.env.LYRA_DISABLE_FAST_FALLBACK;
	if (flag === "1" || flag === "true") return true;
	const fast = process.env.LYRA_MODEL_FAST?.trim();
	const balanced = process.env.LYRA_MODEL_BALANCED?.trim();
	const deep = process.env.LYRA_MODEL_DEEP?.trim();
	return Boolean(fast && fast === balanced && balanced === deep);
}
