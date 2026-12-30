// Isolated Lyra nightshift worker adapter for bounded, sandboxed AFK task execution.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
	ExtensionContext,
	ExtensionFactory,
	ModelRuntime,
	SettingsManager,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { ToolActivityEvent } from "../activity.ts";
import {
	factoryBlockers,
	markFactoryStopped,
	readFactoryMaxFixRounds,
	recordFactoryOutcome,
	shouldBlockFactoryFix,
	startFactoryRun,
	unverifiedFactorySummary,
} from "../factory.ts";
import { checkRequestBudget, isPathInsideWorkspace } from "../guardrails.ts";
import type { MutationCheckResult } from "../mutation-check.ts";
import type { Performance } from "../performance.ts";
import type { HarnessRegistry } from "../registry.ts";
import { pinRouting, type RequestRouting } from "../routing.ts";
import {
	type RunSubHarnessOptions,
	resolveWorkerDestination,
	type SubHarnessRunner,
	sameDestination,
	type WorkerDestination,
} from "../runner.ts";
import { resolveToolLoadout } from "../schema.ts";
import { redactSecrets } from "../secrets.ts";
import type { SpecialistSession } from "../specialists.ts";
import { runSpeculativeBestOfN, type SpeculativeSelection } from "../speculative.ts";
import type {
	InvokeHarnessOutcome,
	InvokeHarnessRequest,
	ModelTierMap,
	SubHarnessEvent,
	SubHarnessRunResult,
	SubHarnessUsage,
} from "../types.ts";
import {
	type DetectedVerifyCommand,
	detectProjectVerification,
	formatDetectedVerifyForPrompt,
} from "../verify-detect.ts";
import { sanitizeBoundedText } from "../worker-reports.ts";
import { isolateParallel, type WorkspaceSwitch } from "../workspaces.ts";
import { captureBranch, type Flow, load, type Task } from "./state.ts";

export interface ExecuteResult {
	ok: boolean;
	evidence: string[];
}

export type SandboxCheckResult = { ok: true; label: string } | { ok: false; reason: string };

export interface SandboxCommandResult {
	code: number;
	output: string;
}

export interface NightshiftSandbox {
	/** Confirm real sandbox isolation is active for this workspace before any worker runs. */
	check(workspacePath: string, ctx: ExtensionContext): Promise<SandboxCheckResult>;
	/** Run a verification or git integrity command inside the sandbox for this workspace. */
	runCommand(command: string, workspacePath: string, signal?: AbortSignal): Promise<SandboxCommandResult>;
	/** Optional sandboxed tool overrides bound to this isolated workspace (forces fresh sessions, no host fallback). */
	createTools?(workspacePath: string): readonly ToolDefinition[];
	/** Sandbox dispatcher. Without one, the native runner requires sandbox tools. */
	runHarness?(request: InvokeHarnessRequest, options: RunSubHarnessOptions): Promise<InvokeHarnessOutcome>;
}

export interface NightshiftExecutorDeps {
	runner: Pick<SubHarnessRunner, "execute">;
	registry?: Pick<HarnessRegistry, "get">;
	specialists: Pick<SpecialistSession, "mode" | "externalActive" | "limit" | "signal">;
	workspaces?: Pick<WorkspaceSwitch, "requireIsolation" | "remember">;
	routing: (ctx: ExtensionContext) => RequestRouting;
	/** Required real sandbox boundary; execution fails closed when omitted or unavailable. */
	sandbox?: NightshiftSandbox;
	/** Isolated checkout creator; defaults to Lyra's `isolateParallel`. */
	isolateWorkspace?: (cwd: string, count: number) => Promise<string[]>;
	/** Project verification command detector; defaults to `detectProjectVerification`. */
	detectVerification?: (cwd: string) => DetectedVerifyCommand[];
	/** Optional mutation check invoked after integration checks pass; surviving mutations block acceptance. */
	mutationCheck?: (workspacePath: string, commands: readonly DetectedVerifyCommand[]) => Promise<MutationCheckResult>;
	sessionLimitMessage?: () => string | undefined;
	addUsage?: (usage: SubHarnessUsage) => void;
	maxFixRounds?: number;
	/** Additional mission constraints, never a replacement for normal admission. */
	mission?: { head: string; check: () => string | undefined; workspaces: Set<string> };
	agentDir?: string;
	modelRuntime?: ModelRuntime;
	settingsManager?: SettingsManager;
	modelTiers?: ModelTierMap;
	defaultThinkingLevel?: () => ThinkingLevel | undefined;
	accountProvider?: () => ExtensionFactory | undefined;
	performance?: Pick<Performance, "record" | "select">;
	onEvent?: (event: SubHarnessEvent) => void;
	onActivity?: (event: ToolActivityEvent) => void;
}

type ProjectGateResult = { ran: boolean; ok: boolean; detail: string };

const MAX_EVIDENCE_ITEMS = 24;
const MAX_EVIDENCE_ITEM_CHARS = 1_000;
const MAX_FEEDBACK_CHARS = 2_000;
const MAX_CONTEXT_EXCERPT_CHARS = 1_500;
const MAX_CHANGED_FILES_SHOWN = 12;
const GIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const REQUIRED_HARNESSES = ["coding", "verify", "reviewer"] as const;

interface DestinationPlan {
	models: ReadonlyMap<string, WorkerDestination>;
	description: string;
	unchanged(): boolean;
}

/** Snapshot scalar identities, not mutable registry, environment or policy references. */
export function resolveDestinations(deps: NightshiftExecutorDeps, ctx: ExtensionContext): DestinationPlan | undefined {
	const resolveModel = (id: string) => {
		const spec = deps.registry?.get(id);
		if (spec?.id !== id) return;
		return resolveWorkerDestination(
			spec,
			{
				modelRuntime: deps.modelRuntime,
				modelRegistry: ctx.modelRegistry,
				defaultModel: ctx.model,
				modelTiers: deps.modelTiers,
			},
			pinRouting(deps.routing(ctx)),
		);
	};
	const models = new Map<string, WorkerDestination>();
	const lines = ["Worker destinations (no model fallback; calls may incur charges):"];
	for (const id of REQUIRED_HARNESSES) {
		const model = resolveModel(id);
		if (!model) return;
		const { provider, id: modelId, api, baseUrl } = model;
		const label = `${provider}/${modelId}`;
		if (!provider || !modelId || /[\p{C}\p{Z}]/u.test(label) || redactSecrets(label).redacted) return;
		models.set(id, { provider, id: modelId, api, baseUrl });
		lines.push(`${id}: ${label}`);
	}
	return {
		models,
		description: lines.join("\n"),
		unchanged() {
			for (const [id, approved] of models) {
				const current = resolveModel(id);
				if (!current || !sameDestination(current, approved)) return false;
			}
			return true;
		},
	};
}

/** Prepare a separate bound runner per confirmation; never store consent on the shared executor. */
export function createExecutor(deps: NightshiftExecutorDeps, approved?: DestinationPlan) {
	return Object.assign((task: Task, ctx: ExtensionContext) => executeWithDeps(task, ctx, deps, approved), {
		prepare(ctx: ExtensionContext) {
			const plan = resolveDestinations(deps, ctx);
			if (!plan) return;
			return { ...plan, run: (task: Task, context: ExtensionContext) => executeWithDeps(task, context, deps, plan) };
		},
	});
}

/** Run `count` (2..4) isolated speculative candidates in parallel and pick the best verified diff deterministically. */
export async function executeSpeculative(
	task: Task,
	ctx: ExtensionContext,
	deps: NightshiftExecutorDeps,
	count = 2,
): Promise<SpeculativeSelection> {
	const total = Math.max(2, Math.min(4, Math.floor(count)));
	const candidateIds = Array.from({ length: total }, (_, i) => `${task.id}-cand-${i + 1}`);
	const runner = createExecutor(deps);
	return runSpeculativeBestOfN({
		candidateIds,
		signal: ctx.signal,
		async runCandidate(candidateId) {
			const result = await runner(task, ctx);
			const wsLine = result.evidence.find((line) => line.startsWith("workspace: "));
			const workspacePath = wsLine ? wsLine.slice("workspace: ".length).split(" ")[0] : "";
			const changesLine = result.evidence.find((line) => line.startsWith("changes: "));
			const fileMatch = changesLine?.match(/(\d+)\s+file\(s\)/);
			const changedFiles = fileMatch ? Number(fileMatch[1]) : 1;
			const mutationPassed = result.evidence.some((line) => line.includes("Mutation killed"));
			return {
				candidateId,
				workspacePath,
				checksPassed: result.ok,
				mutationPassed,
				diffLines: result.evidence.join("\n").length,
				changedFiles,
				costUsd: 0,
				evidence: result.evidence,
			};
		},
	});
}

/**
 * Standalone nightshift task entrypoint.
 * Validates approvals and task invariants, then fails closed because standalone calls lack
 * wired sandbox isolation and session runner dependencies. Use `createExecutor(deps)` in extension wiring.
 */
export async function execute(task: Task, ctx: ExtensionContext): Promise<ExecuteResult> {
	const flowCheck = validateFlowAndTask(task, ctx);
	if (!flowCheck.ok) {
		return failClosed([flowCheck.reason]);
	}
	return failClosed([
		"blocked: isolated nightshift executor is not configured with sandbox and session runner dependencies; refusing host execution",
	]);
}

async function executeWithDeps(
	task: Task,
	ctx: ExtensionContext,
	deps: NightshiftExecutorDeps,
	approved?: DestinationPlan,
): Promise<ExecuteResult> {
	const signal = combineSignals(ctx.signal, deps.specialists.signal);
	if (signal.aborted) {
		return failClosed(["blocked: execution aborted before start"]);
	}

	const preflight = validatePreflight(task, ctx, deps);
	if (!preflight.ok) {
		return failClosed([preflight.reason]);
	}

	const { flow, routing, sandbox } = preflight;
	const unchanged = captureBranch(ctx);
	const releaseIsolation = deps.workspaces?.requireIsolation();
	const evidence: string[] = [];

	try {
		const destinations = approved ?? resolveDestinations(deps, ctx);
		if (!destinations || !destinations.unchanged())
			return failClosed(["blocked: unavailable or changed worker destination"]);
		const prepared = await prepareIsolatedWorkspace(ctx, deps, sandbox, signal);
		if (!prepared.ok) {
			return failClosed([prepared.reason]);
		}

		const { workspacePath, sandboxLabel, initialHead } = prepared;
		if (deps.mission) {
			if (initialHead !== deps.mission.head || deps.mission.workspaces.has(resolve(workspacePath))) {
				return failClosed(["blocked: isolated checkout is reused or differs from the confirmed HEAD"]);
			}
			deps.mission.workspaces.add(resolve(workspacePath));
		}
		deps.workspaces?.remember([workspacePath], ctx);
		evidence.push(`workspace: ${workspacePath} (retained for human review; no commit/merge/push)`);
		evidence.push(`sandbox: ${sandboxLabel}`);

		return await runTaskLoop({
			destinations,
			task,
			flow,
			routing,
			sandbox,
			workspacePath,
			initialHead,
			ctx,
			deps,
			unchanged,
			signal,
			evidence,
		});
	} catch (error) {
		const reason = signal.aborted ? "execution aborted" : formatError(error);
		return failClosed([...evidence, `blocked: ${reason}`]);
	} finally {
		releaseIsolation?.();
	}
}

function validatePreflight(
	task: Task,
	ctx: ExtensionContext,
	deps: NightshiftExecutorDeps,
): { ok: true; flow: Flow; routing: RequestRouting; sandbox: NightshiftSandbox } | { ok: false; reason: string } {
	const flowCheck = validateFlowAndTask(task, ctx);
	if (!flowCheck.ok) return flowCheck;

	if (deps.specialists.mode === "only") {
		return { ok: false, reason: "blocked: AGY-only mode disables native nightshift specialists (AGY is forbidden)" };
	}
	if (deps.specialists.externalActive) {
		return { ok: false, reason: "blocked: external AGY session is active" };
	}
	if (Number.isNaN(deps.specialists.limit) || deps.specialists.limit < 1) {
		return { ok: false, reason: "blocked: session concurrency policy disables worker execution" };
	}
	if (deps.specialists.signal.aborted) {
		return { ok: false, reason: "blocked: specialist session signal is aborted" };
	}

	const limitMessage = deps.sessionLimitMessage?.();
	if (limitMessage) {
		return { ok: false, reason: `blocked: ${limitMessage}` };
	}

	const routing = pinRouting(deps.routing(ctx));
	const budgetError = checkRequestBudget(routing.remaining());
	if (budgetError) {
		return { ok: false, reason: `blocked: ${budgetError}` };
	}

	if (deps.registry) {
		const registryError = validateRegistrySpecs(deps.registry);
		if (registryError) return { ok: false, reason: registryError };
	}

	if (!deps.sandbox) {
		return {
			ok: false,
			reason: "blocked: actual sandbox isolation is not configured; refusing host execution",
		};
	}

	return { ok: true, flow: flowCheck.flow, routing, sandbox: deps.sandbox };
}

function validateFlowAndTask(
	task: Task,
	ctx: ExtensionContext,
): { ok: true; flow: Flow } | { ok: false; reason: string } {
	if (ctx.signal?.aborted) {
		return { ok: false, reason: "blocked: execution aborted before start" };
	}
	if (task.mode !== "afk") {
		return { ok: false, reason: `blocked: task "${task.id}" has mode "${task.mode}" (requires "afk")` };
	}
	if (task.status !== "running") {
		return {
			ok: false,
			reason: `blocked: task "${task.id}" has status "${task.status}" (requires confirmed "running" dispatch)`,
		};
	}
	if (task.criteria.length === 0) {
		return { ok: false, reason: `blocked: task "${task.id}" has no acceptance criteria` };
	}
	if (task.areas.length === 0) {
		return { ok: false, reason: `blocked: task "${task.id}" has no declared areas` };
	}

	const flow = load(ctx);
	if (flow.archived) {
		return { ok: false, reason: "blocked: workflow plan is archived" };
	}
	if (flow.mode !== "autonomous") {
		return { ok: false, reason: `blocked: workflow mode is "${flow.mode}" (requires "autonomous")` };
	}
	if (!flow.approved) {
		return { ok: false, reason: "blocked: workflow plan is not approved" };
	}

	const persisted = flow.tasks.find((item) => item.id === task.id);
	if (!persisted) {
		return { ok: false, reason: `blocked: task "${task.id}" not found in active workflow plan` };
	}
	if (persisted.status !== "running" || !sameTaskDefinition(persisted, task)) {
		return {
			ok: false,
			reason: `blocked: task "${task.id}" does not match the confirmed running task on the board`,
		};
	}

	const taskById = new Map(flow.tasks.map((item) => [item.id, item]));
	for (const depId of persisted.dependsOn) {
		const dep = taskById.get(depId);
		if (!dep || dep.status !== "done") {
			return { ok: false, reason: `blocked: task "${task.id}" has unmet dependency "${depId}"` };
		}
	}

	return { ok: true, flow };
}

function validateRegistrySpecs(registry: Pick<HarnessRegistry, "get">): string | undefined {
	for (const id of REQUIRED_HARNESSES) {
		const spec = registry.get(id);
		if (!spec) {
			return `blocked: required native sub-harness "${id}" is not registered`;
		}
		if (spec.id === "agy") {
			return `blocked: AGY subprocess is forbidden for nightshift phase "${id}"`;
		}
		if (!spec.permissionGate || spec.permissionGate.kind === "allow_all") {
			return `blocked: sub-harness "${id}" lacks a restrictive permission gate`;
		}
		if (id === "verify" || id === "reviewer") {
			const tools = resolveToolLoadout(spec.tools);
			if (tools.includes("write") || tools.includes("edit")) {
				return `blocked: independent "${id}" sub-harness must not have write or edit tools`;
			}
		}
	}
	return undefined;
}

async function prepareIsolatedWorkspace(
	ctx: ExtensionContext,
	deps: NightshiftExecutorDeps,
	sandbox: NightshiftSandbox,
	signal: AbortSignal,
): Promise<
	{ ok: true; workspacePath: string; sandboxLabel: string; initialHead: string } | { ok: false; reason: string }
> {
	const isolate = deps.isolateWorkspace ?? isolateParallel;
	let paths: string[];
	try {
		paths = await isolate(ctx.cwd, 1);
	} catch (error) {
		return { ok: false, reason: `blocked: workspace isolation failed (${formatError(error)})` };
	}

	if (paths.length !== 1) {
		return { ok: false, reason: "blocked: workspace isolation did not return exactly one checkout" };
	}

	const workspacePath = paths[0];
	if (
		!workspacePath ||
		!isAbsolute(workspacePath) ||
		isPathInsideWorkspace(resolve(ctx.cwd), workspacePath) ||
		isPathInsideWorkspace(workspacePath, ctx.cwd)
	) {
		return {
			ok: false,
			reason: "blocked: isolated workspace path overlaps the host checkout; refusing host fallback",
		};
	}

	if (signal.aborted) {
		return { ok: false, reason: "blocked: execution aborted after workspace creation" };
	}

	const sandboxCheck = await sandbox.check(workspacePath, ctx);
	if (!sandboxCheck.ok) {
		return { ok: false, reason: `blocked: sandbox unavailable (${sandboxCheck.reason})` };
	}

	if (!sandbox.runHarness && !sandbox.createTools) {
		return { ok: false, reason: "blocked: missing sandbox dispatcher or tools; refusing host execution" };
	}

	// isolateParallel creates a standalone, clean detached checkout, not a linked worktree.
	const checkout = await sandbox.runCommand(
		`test -d .git && test ! -L .git && test ! -e .git/objects/info/alternates &&
			git rev-parse --show-prefix && git status --porcelain &&
			{ git symbolic-ref -q HEAD; test "$?" -eq 1; }`,
		workspacePath,
		signal,
	);
	if (checkout.code !== 0 || checkout.output.trim() !== "") {
		return { ok: false, reason: "blocked: expected a clean, standalone detached checkout" };
	}

	const initialHead = await readGitHead(sandbox, workspacePath, signal);
	if (!initialHead.ok) {
		return { ok: false, reason: `blocked: ${initialHead.reason}` };
	}

	return {
		ok: true,
		workspacePath,
		sandboxLabel: sandboxCheck.label,
		initialHead: initialHead.sha,
	};
}

interface LoopParams {
	destinations: DestinationPlan;
	task: Task;
	flow: Flow;
	routing: RequestRouting;
	sandbox: NightshiftSandbox;
	workspacePath: string;
	initialHead: string;
	ctx: ExtensionContext;
	deps: NightshiftExecutorDeps;
	unchanged: () => boolean;
	signal: AbortSignal;
	evidence: string[];
}

async function runTaskLoop(params: LoopParams): Promise<ExecuteResult> {
	const { task, flow, routing, sandbox, workspacePath, initialHead, ctx, deps, signal, evidence } = params;
	const rawMaxFixRounds = deps.maxFixRounds ?? readFactoryMaxFixRounds();
	const maxFixRounds = Number.isInteger(rawMaxFixRounds) && rawMaxFixRounds >= 0 ? rawMaxFixRounds : 0;
	const factoryRun = startFactoryRun(maxFixRounds, workspacePath);
	const runOptions = buildRunOptions(workspacePath, routing, sandbox, ctx, deps, signal);
	runOptions.approvedModels = params.destinations.models;
	const detectedCommands =
		deps.detectVerification?.(workspacePath) ?? (await detectSandboxVerification(sandbox, workspacePath, signal));

	let roundFeedback = "";

	for (let attempt = 0; attempt <= maxFixRounds; attempt++) {
		const guardReason = checkRuntimeGuards(params);
		if (guardReason) {
			markFactoryStopped(factoryRun, guardReason.stopReason, unverifiedFactorySummary(guardReason.message));
			evidence.push(`blocked: ${guardReason.message}`);
			return failClosed(evidence);
		}

		if (attempt > 0 && shouldBlockFactoryFix(factoryRun)) {
			evidence.push(`blocked: ${factoryRun.summary}`);
			return failClosed(evidence);
		}

		// Step 1: Bounded fresh TDD implementation (no sessionKey so each round starts fresh).
		const codingRevision = factoryRun.revision;
		const codingOutcome = await dispatchHarness(
			{
				kind: "single",
				task: {
					harnessId: "coding",
					phase: attempt === 0 ? "implement" : `fix-${attempt}`,
					task: buildCodingPrompt(task, flow, detectedCommands, roundFeedback, attempt),
					cwd: workspacePath,
				},
			},
			runOptions,
			sandbox,
			deps,
		);
		recordFactoryOutcome(factoryRun, codingOutcome, codingRevision, [workspacePath]);

		const codingResult = codingOutcome.results[0];
		if (!codingResult || codingResult.kind !== "completed" || codingResult.uncertainEffects) {
			evidence.push(`coding (round ${attempt + 1}): ${summarizeWorkerResult(codingResult)}`);
			evidence.push("blocked: implementation did not complete cleanly");
			return failClosed(evidence);
		}
		evidence.push(`coding (round ${attempt + 1}): completed in ${codingResult.turns} turn(s)`);

		const headAfterCoding = await verifyHeadUnchanged(sandbox, workspacePath, initialHead, signal);
		if (!headAfterCoding.ok) {
			evidence.push(`blocked: ${headAfterCoding.reason}`);
			return failClosed(evidence);
		}

		const fingerprint = await worktreeFingerprint(params);
		const postCodingGuard = checkRuntimeGuards(params);
		if (postCodingGuard) {
			markFactoryStopped(factoryRun, postCodingGuard.stopReason, unverifiedFactorySummary(postCodingGuard.message));
			evidence.push(`blocked: ${postCodingGuard.message}`);
			return failClosed(evidence);
		}

		// Step 2: Independent verification and fresh review in parallel (no sessionKey).
		const checkRevision = factoryRun.revision;
		const checkOutcome = await dispatchHarness(
			{
				kind: "parallel",
				// Each active mission task owns at most one specialist slot.
				concurrency: deps.mission ? 1 : Math.min(2, deps.specialists.limit),
				tasks: [
					{
						harnessId: "verify",
						phase: "verify",
						task: buildVerifyPrompt(task, detectedCommands),
						cwd: workspacePath,
					},
					{
						harnessId: "reviewer",
						phase: "review",
						task: buildReviewPrompt(task, flow),
						cwd: workspacePath,
					},
				],
			},
			runOptions,
			sandbox,
			deps,
		);
		recordFactoryOutcome(factoryRun, checkOutcome, checkRevision, [workspacePath, workspacePath]);

		const verifyResult = checkOutcome.results.find((item) => item.harnessId === "verify");
		const reviewResult = checkOutcome.results.find((item) => item.harnessId === "reviewer");
		evidence.push(
			`verify (round ${attempt + 1}): ${factoryRun.verifyWorker ?? "missing"} (${summarizeWorkerResult(verifyResult)})`,
		);
		evidence.push(
			`review (round ${attempt + 1}): ${factoryRun.lastReview ?? "missing"} (${summarizeWorkerResult(reviewResult)})`,
		);

		if (
			verifyResult?.kind !== "completed" ||
			reviewResult?.kind !== "completed" ||
			verifyResult.uncertainEffects ||
			reviewResult.uncertainEffects
		) {
			return failClosed([...evidence, "blocked: incomplete or uncertain verification; no automatic retry"]);
		}
		const headAfterChecks = await verifyHeadUnchanged(sandbox, workspacePath, initialHead, signal);
		if (!headAfterChecks.ok) {
			evidence.push(`blocked: ${headAfterChecks.reason}`);
			return failClosed(evidence);
		}

		if ((await worktreeFingerprint(params)) !== fingerprint)
			return failClosed([...evidence, "blocked: worktree changed during verification or review"]);
		if (deps.mission) {
			const guard = checkRuntimeGuards(params);
			if (guard) return failClosed([...evidence, `blocked: ${guard.message}`]);
		}
		// Step 3: Independent sandboxed integration checks (fail closed if none detected or any fails).
		const projectVerify = await runSandboxedVerification(params, detectedCommands, fingerprint);
		evidence.push(`integration checks (round ${attempt + 1}): ${projectVerify.detail}`);

		const headAfterVerify = await verifyHeadUnchanged(sandbox, workspacePath, initialHead, signal);
		if (!headAfterVerify.ok) {
			evidence.push(`blocked: ${headAfterVerify.reason}`);
			return failClosed(evidence);
		}

		// Step 4: Evaluate combined factory + project gate (plus optional mutation check).
		const blockers = factoryBlockers(factoryRun, projectVerify);
		if (blockers.length === 0 && deps.mutationCheck) {
			const mutation = await deps.mutationCheck(workspacePath, detectedCommands);
			evidence.push(`mutation check (round ${attempt + 1}): ${mutation.detail}`);
			if (mutation.kind === "survived") {
				blockers.push(`weak tests: ${mutation.detail}`);
			}
		}
		if (blockers.length === 0) {
			const changesSummary = await readChangedFilesSummary(sandbox, workspacePath, signal);
			if (changesSummary) {
				evidence.push(`changes: ${changesSummary}`);
			}
			return { ok: true, evidence: finalizeEvidence(evidence) };
		}

		evidence.push(`round ${attempt + 1} blockers: ${blockers.join("; ")}`);

		if (attempt < maxFixRounds && !shouldBlockFactoryFix(factoryRun)) {
			roundFeedback = buildRoundFeedback(blockers, verifyResult, reviewResult, projectVerify);
			continue;
		}

		shouldBlockFactoryFix(factoryRun);
		const finalReason = factoryRun.summary || `unresolved blockers: ${blockers.join("; ")}`;
		evidence.push(`blocked: ${finalReason}`);
		return failClosed(evidence);
	}

	return failClosed([...evidence, "blocked: factory loop exited without verified approval"]);
}

async function dispatchHarness(
	request: InvokeHarnessRequest,
	options: RunSubHarnessOptions,
	sandbox: NightshiftSandbox,
	deps: NightshiftExecutorDeps,
): Promise<InvokeHarnessOutcome> {
	if (!sandbox.runHarness && !options.sandboxTools?.length) {
		throw new Error("Missing sandbox dispatcher or tools; refusing host execution");
	}
	const outcome = sandbox.runHarness
		? await sandbox.runHarness(request, options)
		: await deps.runner.execute(request, options);
	deps.addUsage?.(outcome.usage);
	for (const result of outcome.results) {
		const expected = options.approvedModels?.get(result.harnessId);
		if (
			!expected ||
			result.mixedModels ||
			(result.model !== undefined && result.model !== `${expected.provider}/${expected.id}`)
		)
			throw new Error("Unexpected worker destination");
	}
	return outcome;
}

function buildRunOptions(
	workspacePath: string,
	routing: RequestRouting,
	sandbox: NightshiftSandbox,
	ctx: ExtensionContext,
	deps: NightshiftExecutorDeps,
	signal: AbortSignal,
): RunSubHarnessOptions {
	const sandboxTools = sandbox.createTools?.(workspacePath);
	if (!sandbox.runHarness) {
		if (!sandboxTools?.length) throw new Error("Sandbox tools unavailable; refusing host execution");
		const names = new Set(sandboxTools.map((tool) => tool.name));
		if (names.size !== sandboxTools.length) throw new Error("Duplicate sandbox tools");
		for (const id of REQUIRED_HARNESSES) {
			const spec = deps.registry?.get(id);
			if (!spec) continue;
			for (const name of resolveToolLoadout(spec.tools)) {
				if (!names.has(name)) throw new Error(`Missing sandbox tool ${name} for ${id}`);
			}
		}
	}
	return {
		cwd: workspacePath,
		agentDir: deps.agentDir,
		signal,
		modelRuntime: deps.modelRuntime,
		modelRegistry: ctx.modelRegistry,
		defaultModel: ctx.model,
		modelTiers: deps.modelTiers,
		defaultThinkingLevel: deps.defaultThinkingLevel?.(),
		accountProvider: deps.accountProvider?.(),
		settingsManager: deps.settingsManager,
		routing,
		performance: deps.performance,
		...(sandboxTools !== undefined ? { sandboxTools } : {}),
		onEvent: deps.onEvent,
		onActivity: deps.onActivity,
	};
}

function checkRuntimeGuards(
	params: LoopParams,
): { stopReason: "budget" | "tokens" | "error"; message: string } | undefined {
	const { signal, routing, deps, unchanged } = params;
	if (deps.mission && !unchanged()) return { stopReason: "error", message: "mission branch changed" };
	if (signal.aborted) {
		return { stopReason: "error", message: "execution aborted" };
	}
	if (!params.destinations.unchanged())
		return { stopReason: "error", message: "worker destination changed after confirmation" };
	const reason = deps.mission?.check();
	if (reason) return { stopReason: "error", message: reason };
	if (deps.specialists.mode === "only") {
		return { stopReason: "error", message: "AGY-only mode disabled native specialists" };
	}
	if (deps.specialists.externalActive) {
		return { stopReason: "error", message: "external AGY session became active" };
	}
	const limitMessage = deps.sessionLimitMessage?.();
	if (limitMessage) {
		return {
			stopReason: /token/i.test(limitMessage) ? "tokens" : "budget",
			message: limitMessage,
		};
	}
	const budgetError = checkRequestBudget(routing.remaining());
	if (budgetError) {
		return {
			stopReason: /token/i.test(budgetError) ? "tokens" : "budget",
			message: budgetError,
		};
	}
	return undefined;
}

// Keep the shared detector, but never let it follow checkout symlinks on the host.
const MANIFESTS = [
	"package.json",
	"pyproject.toml",
	"Cargo.toml",
	"go.mod",
	"pnpm-lock.yaml",
	"yarn.lock",
	"bun.lockb",
	"bun.lock",
];

async function detectSandboxVerification(
	sandbox: NightshiftSandbox,
	workspacePath: string,
	signal: AbortSignal,
): Promise<DetectedVerifyCommand[]> {
	const result = await sandbox.runCommand(
		`node -e '
		const fs = require("node:fs");
		const files = ${JSON.stringify(MANIFESTS)}.map((path, index) => {
			const stat = fs.lstatSync(path, { throwIfNoEntry: false });
			if (!stat) return null;
			if (!stat.isFile()) throw new Error("Invalid verification manifest");
			if (index >= 2) return "";
			if (stat.size > 1048576) throw new Error("Verification manifest too large");
			return fs.readFileSync(path, "utf8");
		});
		console.log(JSON.stringify(files));'`,
		workspacePath,
		signal,
	);
	if (result.code !== 0) throw new Error("Sandbox verification manifest inspection failed");
	const files: unknown = JSON.parse(result.output);
	if (!Array.isArray(files) || files.length !== MANIFESTS.length) throw new Error("Invalid sandbox manifest response");
	const mirror = await mkdtemp(join(tmpdir(), "lyra-manifests-"));
	try {
		for (const [index, name] of MANIFESTS.entries()) {
			const content: unknown = files[index];
			if (content === null) continue;
			if (typeof content !== "string") throw new Error("Invalid sandbox manifest content");
			await writeFile(join(mirror, name), content, { flag: "wx" });
		}
		return detectProjectVerification(mirror);
	} finally {
		await rm(mirror, { recursive: true, force: true });
	}
}

// Hash raw worktree bytes, not Git's stat cache, text filters or porcelain status. Keep paths
// and data inside the sandbox, and include the index so staging-only edits also invalidate review.
const FINGERPRINT_COMMAND = String.raw`node --input-type=commonjs -e '
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const list = (...args) => execFileSync("git", ["-c", "core.fsmonitor=false", "ls-files", "-z", ...args], {maxBuffer: 32 << 20});
const hash = createHash("sha256");
const field = data => hash.update(String(data.length) + ":").update(data);
field(list("--stage"));
const paths = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(list("--cached", "--others", "--exclude-standard"));
const buffer = Buffer.alloc(65536);
for (const path of paths.split("\0").filter(Boolean).sort()) {
	field(Buffer.from(path));
	const stat = fs.lstatSync(path, {throwIfNoEntry: false});
	if (!stat) { field("missing"); continue; }
	field(String(stat.mode));
	if (stat.isSymbolicLink()) { field(fs.readlinkSync(path, {encoding: "buffer"})); continue; }
	if (!stat.isFile()) throw new Error("Unsupported worktree entry");
	const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
	const content = createHash("sha256");
	let n;
	while ((n = fs.readSync(fd, buffer))) content.update(buffer.subarray(0, n));
	fs.closeSync(fd);
	field(content.digest());
}
console.log(hash.digest("hex"));'`;

async function worktreeFingerprint({ sandbox, workspacePath, signal }: LoopParams): Promise<string> {
	const result = await sandbox.runCommand(FINGERPRINT_COMMAND, workspacePath, signal);
	const digest = result.output.trim();
	if (result.code !== 0 || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Cannot fingerprint sandbox worktree");
	return digest;
}

async function runSandboxedVerification(
	params: LoopParams,
	commands: readonly DetectedVerifyCommand[],
	fingerprint: string,
): Promise<ProjectGateResult> {
	const { sandbox, workspacePath, signal } = params;
	if (commands.length === 0) {
		return { ran: false, ok: false, detail: "no detected verification commands" };
	}
	const passed: string[] = [];
	for (const entry of commands) {
		if (signal.aborted) {
			return { ran: passed.length > 0, ok: false, detail: "aborted during integration checks" };
		}
		const result = await sandbox.runCommand(entry.command, workspacePath, signal);
		if ((await worktreeFingerprint(params)) !== fingerprint)
			throw new Error("worktree changed during integration checks");
		if (result.code !== 0) {
			const excerpt = sanitizeBoundedText(result.output, 240);
			const suffix = excerpt ? ` — ${excerpt}` : "";
			return {
				ran: true,
				ok: false,
				detail: `failed: ${entry.command} (exit ${result.code})${suffix}`,
			};
		}
		passed.push(`${entry.command}: exit 0`);
	}
	return { ran: true, ok: true, detail: `passed (${passed.join(", ")})` };
}

async function readGitHead(
	sandbox: NightshiftSandbox,
	workspacePath: string,
	signal: AbortSignal,
): Promise<{ ok: true; sha: string } | { ok: false; reason: string }> {
	const result = await sandbox.runCommand("git rev-parse --verify HEAD", workspacePath, signal);
	const sha = result.output.trim();
	if (result.code !== 0 || !GIT_SHA_RE.test(sha)) {
		return { ok: false, reason: "unable to verify isolated workspace git HEAD" };
	}
	return { ok: true, sha };
}

async function verifyHeadUnchanged(
	sandbox: NightshiftSandbox,
	workspacePath: string,
	initialHead: string,
	signal: AbortSignal,
): Promise<{ ok: true } | { ok: false; reason: string }> {
	const current = await readGitHead(sandbox, workspacePath, signal);
	if (!current.ok) return current;
	if (current.sha !== initialHead) {
		return {
			ok: false,
			reason: "isolated workspace HEAD changed; commits, merges, and history rewrites are forbidden",
		};
	}
	return { ok: true };
}

async function readChangedFilesSummary(
	sandbox: NightshiftSandbox,
	workspacePath: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	const result = await sandbox.runCommand("git status --porcelain", workspacePath, signal);
	if (result.code !== 0) return undefined;
	const files = result.output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (files.length === 0) return "no uncommitted file changes";
	const shown = files.slice(0, MAX_CHANGED_FILES_SHOWN).join(", ");
	const extra = files.length > MAX_CHANGED_FILES_SHOWN ? ` (+${files.length - MAX_CHANGED_FILES_SHOWN} more)` : "";
	return `${files.length} file(s): ${shown}${extra}`;
}

function buildCodingPrompt(
	task: Task,
	flow: Flow,
	commands: readonly DetectedVerifyCommand[],
	feedback: string,
	attempt: number,
): string {
	const lines = [
		`Implement AFK task ${task.id}: ${task.title}`,
		"Use bounded TDD: write or update focused tests first (red -> green -> refactor) to cover every acceptance criterion.",
		"Rules: edit only inside this isolated workspace and stay focused on the declared areas. NEVER run git commit, git merge, git push, or invoke AGY. Leave changes uncommitted for human review.",
		"",
		`Declared areas: ${task.areas.join(", ")}`,
		"Acceptance criteria:",
		...task.criteria.map((criterion, index) => `${index + 1}. ${criterion}`),
	];
	if (flow.brief.trim()) {
		lines.push("", `Plan brief: ${sanitizeBoundedText(flow.brief, MAX_CONTEXT_EXCERPT_CHARS)}`);
	}
	if (flow.prd.trim()) {
		lines.push("", `PRD excerpt: ${sanitizeBoundedText(flow.prd, MAX_CONTEXT_EXCERPT_CHARS)}`);
	}
	const verifyText = formatDetectedVerifyForPrompt(commands);
	if (verifyText) {
		lines.push("", "Detected project checks:", verifyText);
	}
	if (attempt > 0 && feedback) {
		lines.push(
			"",
			`Fix round ${attempt}: address these unresolved verification/review blockers without regressions:`,
			feedback,
		);
	}
	return lines.join("\n");
}

function buildVerifyPrompt(task: Task, commands: readonly DetectedVerifyCommand[]): string {
	const lines = [
		`Independently verify AFK task ${task.id}: ${task.title}`,
		"Do NOT edit source files. Do NOT run git commit, git merge, or git push.",
		"Run relevant tests, typechecks, linters, and builds in this isolated workspace and report one `command: exit <number>` line per check linked to the acceptance criteria.",
		"",
		`Declared areas: ${task.areas.join(", ")}`,
		"Acceptance criteria:",
		...task.criteria.map((criterion, index) => `${index + 1}. ${criterion}`),
	];
	const verifyText = formatDetectedVerifyForPrompt(commands);
	if (verifyText) {
		lines.push("", "Detected project checks:", verifyText);
	}
	return lines.join("\n");
}

function buildReviewPrompt(task: Task, flow: Flow): string {
	const lines = [
		`Perform a fresh independent code review of AFK task ${task.id}: ${task.title}`,
		"Inspect `git diff` and `git status` in this isolated workspace without editing files, committing, merging, or pushing.",
		"Verify every acceptance criterion, scope adherence to declared areas, test quality, error handling, security/redaction, and code standards.",
		'Begin your response with `<review verdict="approve">` or `<review verdict="request_changes">` followed by concise file:line findings and close with `</review>`.',
		"",
		`Declared areas: ${task.areas.join(", ")}`,
		"Acceptance criteria:",
		...task.criteria.map((criterion, index) => `${index + 1}. ${criterion}`),
	];
	if (flow.brief.trim()) {
		lines.push("", `Plan brief: ${sanitizeBoundedText(flow.brief, MAX_CONTEXT_EXCERPT_CHARS)}`);
	}
	return lines.join("\n");
}

function buildRoundFeedback(
	blockers: readonly string[],
	verifyResult: SubHarnessRunResult | undefined,
	reviewResult: SubHarnessRunResult | undefined,
	projectVerify: ProjectGateResult,
): string {
	const parts = [`Blockers: ${blockers.join("; ")}`];
	if (!projectVerify.ok) {
		parts.push(`Integration check: ${projectVerify.detail}`);
	}
	const verifyDetail = extractResultDetail(verifyResult);
	if (verifyDetail) {
		parts.push(`Verify report: ${verifyDetail}`);
	}
	const reviewDetail = extractResultDetail(reviewResult);
	if (reviewDetail) {
		parts.push(`Review feedback: ${reviewDetail}`);
	}
	return sanitizeBoundedText(parts.join("\n"), MAX_FEEDBACK_CHARS);
}

function extractResultDetail(result: SubHarnessRunResult | undefined): string {
	if (!result) return "";
	switch (result.kind) {
		case "completed":
			return sanitizeBoundedText(result.handoffNote || result.output, 600);
		case "failed":
			return sanitizeBoundedText(result.error || result.handoffNote || result.partialOutput, 600);
		case "aborted":
			return sanitizeBoundedText(result.handoffNote || result.partialOutput || "aborted", 600);
	}
}

function summarizeWorkerResult(result: SubHarnessRunResult | undefined): string {
	if (!result) return "missing";
	switch (result.kind) {
		case "completed":
			return result.uncertainEffects ? "uncertain shell effects" : `${result.turns} turn(s)`;
		case "failed":
			return `failed: ${sanitizeBoundedText(result.error, 200) || "error"}`;
		case "aborted":
			return "aborted";
	}
}

function combineSignals(a: AbortSignal | undefined, b: AbortSignal): AbortSignal {
	return a ? AbortSignal.any([a, b]) : b;
}

function sameTaskDefinition(a: Task, b: Task): boolean {
	return (
		a.id === b.id &&
		a.title === b.title &&
		a.mode === b.mode &&
		sameStrings(a.criteria, b.criteria) &&
		sameStrings(a.dependsOn, b.dependsOn) &&
		sameStrings(a.areas, b.areas)
	);
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function formatError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	return sanitizeBoundedText(raw, 240) || "unknown error";
}

function failClosed(evidence: readonly string[]): ExecuteResult {
	return { ok: false, evidence: finalizeEvidence(evidence) };
}

function finalizeEvidence(items: readonly string[]): string[] {
	const cleaned: string[] = [];
	for (const item of items) {
		const text = sanitizeBoundedText(item, MAX_EVIDENCE_ITEM_CHARS);
		if (text) cleaned.push(text);
	}
	if (cleaned.length <= MAX_EVIDENCE_ITEMS) return cleaned;
	// Preserve leading isolation metadata (workspace/sandbox) and the most recent outcome/blocker lines.
	const headCount = 2;
	return [...cleaned.slice(0, headCount), ...cleaned.slice(-(MAX_EVIDENCE_ITEMS - headCount))];
}
