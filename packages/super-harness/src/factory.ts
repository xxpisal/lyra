import { spawn } from "node:child_process";
import type { InvokeHarnessOutcome, SubHarnessRunResult } from "./types.ts";
import { detectProjectVerification } from "./verify-detect.ts";
import { reviewVerdict, verificationReport } from "./worker-reports.ts";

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
	cwd: string;
	maxFixRounds: number;
	codingCalls: number;
	revision: number;
	codingIncomplete?: boolean;
	fixRounds: number;
	verifyWorker?: ReturnType<typeof verificationReport>;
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

export function startFactoryRun(maxFixRounds = readFactoryMaxFixRounds(), cwd = process.cwd()): FactoryRun {
	return {
		cwd,
		maxFixRounds,
		codingCalls: 0,
		revision: 0,
		fixRounds: 0,
		summary: "",
	};
}

interface FactoryStep {
	id: "scout" | "implement" | "verify" | "review" | "report";
	dependsOn: FactoryStep["id"][];
	work: string;
}

/** Preserve ordered prerequisites; unlabeled prose and code stay intact rather than guessing at dependencies. */
export function buildFactoryPlan(task: string) {
	const scopes = /^(?:```|~~~)/m.test(task) ? [task] : task.split(/\n(?=(?:[-*+] |\d+[.)] ))/);
	const acceptance = scopes.map((scope, index) => ({
		id: `A${index + 1}`,
		scope,
		dependsOn: index > 0 && /^\d+[.)] /.test(scope) && /^\d+[.)] /.test(scopes[index - 1]) ? [`A${index}`] : [],
	}));
	const steps: FactoryStep[] = [
		{
			id: "scout",
			dependsOn: [],
			work: "`research`: inspect prior art, APIs and schemas. Map each acceptance ID to files, observable checks, dependencies and blockers. Record high-pain decisions with `record_decision`.",
		},
		{
			id: "implement",
			dependsOn: ["scout"],
			work: "`coding`: implement prerequisites first, then independent items in the same call. Serialize overlapping writes. Reuse utilities, merge duplicates and avoid workarounds.",
		},
		{
			id: "verify",
			dependsOn: ["implement"],
			work: "`verify`: run relevant build, lint, typecheck and tests. Require one `command: exit <number>` line per check, linked to acceptance IDs; list gaps.",
		},
		{
			id: "review",
			dependsOn: ["implement"],
			work: "`reviewer`: independently check the final diff against each ID, duplication, abstractions and clarity. Return a review verdict.",
		},
		{
			id: "report",
			dependsOn: ["verify", "review"],
			work: "Lead with observed outcomes and remaining blockers by ID, then files touched and verification evidence. Missing checks, approval or prerequisites mean unverified; prose is not proof.",
		},
	];
	return { acceptance, steps };
}

export function buildFactoryPrompt(task: string, maxFixRounds: number): string {
	const { acceptance, steps } = buildFactoryPlan(task);
	return [
		"Execute this task using Lyra's **Software Factory backpressure loop**:",
		...steps.map(({ id, dependsOn, work }) => `${id} [after: ${dependsOn.join(" + ") || "start"}] ${work}`),
		"Run mandatory verify and review in parallel only after coding finishes. Report worker results as unverified; the project gate is separate. Do not add calls per item. Stop blocked work, not independent work.",
		`If checks fail or review requests changes, fix with \`coding\` and repeat both checks for at most ${maxFixRounds} fix rounds. At the cap report unresolved blockers as unverified.`,
		"Task: acceptance scope (apply shared constraints across items)",
		...acceptance.map(
			({ id, scope, dependsOn }) => `${id}${dependsOn.length ? ` [after: ${dependsOn[0]}]` : ""}: ${scope}`,
		),
	].join("\n");
}

export function invalidateFactoryProof(run: FactoryRun): void {
	run.revision++;
	run.verifyWorker = undefined;
	run.lastVerify = undefined;
	run.lastReview = undefined;
}

/** Parallel results are in request order, not proof that checks observed a completed edit. */
export function recordFactoryOutcome(
	run: FactoryRun,
	outcome: InvokeHarnessOutcome,
	revision: number,
	workerCwds: readonly string[],
): void {
	const concurrentChange =
		revision !== run.revision ||
		(outcome.mode === "parallel" && outcome.results.some((result) => result.harnessId === "coding"));
	let verifyBlocked = false;
	let reviewBlocked = false;
	let interrupted = false;
	for (const [index, result] of outcome.results.entries()) {
		if (concurrentChange && result.harnessId !== "coding") continue;
		// A successful sibling cannot clear a blocker from another parallel worker.
		if (result.harnessId === "verify" && verifyBlocked) continue;
		if (result.harnessId === "reviewer" && reviewBlocked) continue;
		// A checkout of the same commit need not contain the target's uncommitted edits.
		if (workerCwds[index] !== run.cwd) {
			if (result.harnessId !== "coding") continue;
			invalidateFactoryProof(run);
			run.codingIncomplete = true;
			interrupted = outcome.mode === "parallel";
			continue;
		}
		const kind = result.uncertainEffects ? "aborted" : result.kind;
		recordFactoryHarnessResult(run, result.harnessId, result.kind === "completed" ? result.output : "", kind);
		if (outcome.mode !== "parallel") continue;
		if (result.harnessId === "verify") verifyBlocked = run.verifyWorker !== "reported";
		if (result.harnessId === "reviewer") reviewBlocked = run.lastReview !== "approve";
		if (result.harnessId === "coding" && kind !== "completed") interrupted = true;
	}
	if (interrupted) run.codingIncomplete = true;
}

export function recordFactoryHarnessResult(
	run: FactoryRun,
	harnessId: string,
	output: string,
	kind: SubHarnessRunResult["kind"] = "completed",
): void {
	if (harnessId === "coding") {
		if (run.codingCalls > 0) run.fixRounds += 1;
		run.codingCalls += 1;
		invalidateFactoryProof(run);
		run.codingIncomplete = kind !== "completed";
	} else if (harnessId === "verify") {
		// A worker can flag trouble but only an observed project gate can establish a pass.
		run.verifyWorker = kind === "completed" ? verificationReport(output) : "failed";
		run.lastVerify = run.verifyWorker === "failed" ? "fail" : undefined;
	} else if (harnessId === "reviewer") {
		run.lastReview = kind === "completed" ? reviewVerdict(output) : undefined;
	}
}

export function unverifiedFactorySummary(detail: string): string {
	return `Unverified: ${detail} Partial output is not a completed or verified result.`;
}

export function shouldBlockFactoryFix(run: FactoryRun): boolean {
	if (run.codingCalls === 0) return false;
	if (run.fixRounds < run.maxFixRounds) return false;
	const blocked = run.lastVerify !== "pass" || run.lastReview !== "approve";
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

type ProjectGate = { ran: boolean; ok: boolean; detail?: string } | "skipped";

export function factoryBlockers(run: FactoryRun, projectVerify?: ProjectGate): string[] {
	const blockers: string[] = [];
	if (run.stopped) blockers.push(`stopped: ${run.stopped}`);
	if (run.codingIncomplete) blockers.push("implementation interrupted");
	if (run.verifyWorker === "failed") blockers.push("verify worker failed");
	else if (run.verifyWorker === "blocked") blockers.push("verify worker blocked");
	else if (run.verifyWorker === "unknown") blockers.push("verify report lacks exit evidence");
	else if (run.verifyWorker !== "reported") blockers.push("verify report missing");
	if (run.lastReview !== "approve")
		blockers.push(run.lastReview === "request_changes" ? "review requested changes" : "review approval missing");
	if (projectVerify !== "skipped" && (!projectVerify?.ran || !projectVerify.ok))
		blockers.push(
			projectVerify?.detail || (projectVerify?.ran ? "project verification failed" : "project verification not run"),
		);
	return blockers;
}

export function factoryHeadlessExitCode(run: FactoryRun, projectVerify?: ProjectGate): number {
	return factoryBlockers(run, projectVerify).length ? 1 : 0;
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
