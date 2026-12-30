import { type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { ProviderHealthTracker } from "../src/failover.ts";
import {
	createExecutor,
	execute,
	type NightshiftExecutorDeps,
	type NightshiftSandbox,
	type SandboxCommandResult,
} from "../src/flow/execute.ts";
import { type Flow, save, type Task } from "../src/flow/state.ts";
import { CODING_SUB_HARNESS, REVIEWER_SUB_HARNESS, VERIFY_SUB_HARNESS } from "../src/presets.ts";
import { HarnessRegistry } from "../src/registry.ts";
import type { RequestRouting } from "../src/routing.ts";
import { createEmptyUsage, type RunSubHarnessOptions } from "../src/runner.ts";
import { BUILTIN_CODING_TOOLS } from "../src/schema.ts";
import { SpecialistSession } from "../src/specialists.ts";
import type { InvokeHarnessOutcome, InvokeHarnessRequest, SubHarnessRunResult, SubHarnessUsage } from "../src/types.ts";
import type { DetectedVerifyCommand } from "../src/verify-detect.ts";

const INITIAL_SHA = "a".repeat(40);
const CHANGED_SHA = "b".repeat(40);
const INITIAL_FINGERPRINT = "1".repeat(64);
const CHANGED_FINGERPRINT = "2".repeat(64);
const HOST_CWD = "/tmp/lyra-host-repo";
const ISOLATED_CWD = "/tmp/lyra-isolated-worktree-1";

const DEFAULT_MODEL = {
	provider: "anthropic",
	id: "claude-sonnet-4-5",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200_000,
	maxTokens: 8192,
};

function makeTask(overrides: Partial<Task> = {}): Task {
	return {
		id: "t1",
		title: "Implement isolated adapter",
		criteria: ["Runs in isolated worktree + sandbox", "Fails closed without approval"],
		dependsOn: [],
		areas: ["packages/super-harness/src/flow/execute.ts"],
		mode: "afk",
		status: "running",
		evidence: [],
		...overrides,
	};
}

function makeFlow(overrides: Partial<Flow> = {}): Flow {
	return {
		mode: "autonomous",
		brief: "Nightshift isolated execution",
		prd: "Execute one confirmed AFK task safely.",
		tasks: [makeTask()],
		approved: true,
		archived: false,
		...overrides,
	};
}

function makeUsage(tokens = 100, cost = 0.01): SubHarnessUsage {
	return {
		...createEmptyUsage(),
		input: Math.floor(tokens * 0.7),
		output: Math.ceil(tokens * 0.3),
		totalTokens: tokens,
		cost,
	};
}

function completedResult(
	harnessId: string,
	output: string,
	overrides: Partial<SubHarnessRunResult> = {},
): SubHarnessRunResult {
	return {
		kind: "completed",
		harnessId,
		task: "task",
		output,
		handoffNote: "",
		turns: 2,
		usage: makeUsage(),
		...overrides,
	} as SubHarnessRunResult;
}

function createTestContext(flow?: Flow, options: { cwd?: string; signal?: AbortSignal } = {}) {
	const cwd = options.cwd ?? HOST_CWD;
	const sessionManager = SessionManager.inMemory(cwd);
	const pi = {
		appendEntry(customType: string, data?: unknown) {
			sessionManager.appendCustomEntry(customType, data);
		},
	} as unknown as ExtensionAPI;
	if (flow) {
		save(pi, flow);
	}
	const notify = vi.fn();
	const ctx = {
		cwd,
		hasUI: true,
		signal: options.signal,
		sessionManager,
		model: DEFAULT_MODEL,
		scopedModels: [],
		modelRegistry: { getAvailable: () => [DEFAULT_MODEL] },
		ui: { notify },
	} as unknown as ExtensionContext;
	return { ctx, notify, sessionManager, pi };
}

function createDeps(
	overrides: {
		runnerExecute?: (request: InvokeHarnessRequest, options?: RunSubHarnessOptions) => Promise<InvokeHarnessOutcome>;
		sandbox?: NightshiftSandbox | undefined;
		isolateWorkspace?: (cwd: string, count: number) => Promise<string[]>;
		detectVerification?: (cwd: string) => DetectedVerifyCommand[];
		remaining?: RequestRouting["remaining"];
		sessionLimitMessage?: () => string | undefined;
		registry?: HarnessRegistry;
		specialists?: SpecialistSession;
		maxFixRounds?: number;
		headRef?: { current: string };
		fingerprintRef?: { current: string };
		statusOutput?: string;
		checkCommandResult?: SandboxCommandResult;
	} = {},
) {
	const headRef = overrides.headRef ?? { current: INITIAL_SHA };
	const fingerprintRef = overrides.fingerprintRef ?? { current: INITIAL_FINGERPRINT };
	const releaseIsolation = vi.fn();
	const requireIsolation = vi.fn(() => releaseIsolation);
	const remember = vi.fn();
	const addUsage = vi.fn();

	const defaultRunnerExecute = vi.fn(
		async (request: InvokeHarnessRequest, _options?: RunSubHarnessOptions): Promise<InvokeHarnessOutcome> => {
			if (request.kind === "single" && request.task.harnessId === "coding") {
				return {
					mode: "single",
					results: [completedResult("coding", "Implemented with TDD.")],
					usage: makeUsage(200, 0.02),
				};
			}
			if (request.kind === "parallel") {
				return {
					mode: "parallel",
					results: [
						completedResult("verify", "vitest --run: exit 0"),
						completedResult("reviewer", '<review verdict="approve">Matches criteria and standards.</review>'),
					],
					usage: makeUsage(150, 0.015),
				};
			}
			throw new Error(`Unexpected request kind: ${request.kind}`);
		},
	);

	const runCommand = vi.fn(async (command: string): Promise<SandboxCommandResult> => {
		if (command.includes("git symbolic-ref -q HEAD")) return { code: 0, output: "\n" };
		if (command === "git rev-parse --verify HEAD") {
			return { code: 0, output: `${headRef.current}\n` };
		}
		if (command.includes("ls-files") && command.includes("sha256")) {
			return { code: 0, output: `${fingerprintRef.current}\n` };
		}
		if (command === "git status --porcelain") {
			return { code: 0, output: overrides.statusOutput ?? " M packages/super-harness/src/flow/execute.ts\n" };
		}
		return overrides.checkCommandResult ?? { code: 0, output: "ok" };
	});

	const defaultSandbox: NightshiftSandbox = {
		check: vi.fn(async () => ({ ok: true as const, label: "docker-isolated" })),
		runCommand,
		createTools: vi.fn(() =>
			BUILTIN_CODING_TOOLS.map((name) => ({
				name,
				label: name,
				description: name,
				parameters: Type.Object({}),
				execute: vi.fn(),
			})),
		),
	};

	const runnerExecute = overrides.runnerExecute ? vi.fn(overrides.runnerExecute) : defaultRunnerExecute;
	const isolateWorkspace = vi.fn(overrides.isolateWorkspace ?? (async () => [ISOLATED_CWD]));
	const detectVerification = vi.fn(
		overrides.detectVerification ??
			(() => [{ kind: "check" as const, command: "npm run check", source: "package.json (check)" }]),
	);

	const specialists = overrides.specialists ?? new SpecialistSession();
	const registry =
		overrides.registry ??
		new HarnessRegistry({
			cwd: HOST_CWD,
			builtins: [CODING_SUB_HARNESS, VERIFY_SUB_HARNESS, REVIEWER_SUB_HARNESS],
		});

	const routing: RequestRouting = {
		policy: { enabled: false, allowPaid: false, allowCrossProvider: false, models: [] },
		health: new ProviderHealthTracker(),
		remaining: overrides.remaining ?? (() => ({ maxTotalTokens: 100_000, maxCostUsd: 5 })),
		notify: vi.fn(),
	};

	const deps: NightshiftExecutorDeps = {
		runner: { execute: runnerExecute },
		registry,
		specialists,
		workspaces: { requireIsolation, remember },
		routing: () => routing,
		sandbox: "sandbox" in overrides ? overrides.sandbox : defaultSandbox,
		isolateWorkspace,
		detectVerification,
		sessionLimitMessage: overrides.sessionLimitMessage,
		addUsage,
		maxFixRounds: overrides.maxFixRounds ?? 2,
	};

	return {
		deps,
		runnerExecute,
		isolateWorkspace,
		detectVerification,
		runCommand,
		requireIsolation,
		releaseIsolation,
		remember,
		addUsage,
		specialists,
		routing,
		sandbox: deps.sandbox,
	};
}

describe("standalone execute", () => {
	it("validates approvals first and fails closed without wired sandbox and runner dependencies", async () => {
		const unapproved = createTestContext(makeFlow({ approved: false }));
		const unapprovedResult = await execute(makeTask(), unapproved.ctx);
		expect(unapprovedResult.ok).toBe(false);
		expect(unapprovedResult.evidence[0]).toContain("not approved");

		const approved = createTestContext(makeFlow());
		const approvedResult = await execute(makeTask(), approved.ctx);
		expect(approvedResult.ok).toBe(false);
		expect(approvedResult.evidence[0]).toContain("refusing host execution");
	});
});

describe("createExecutor preflight and policy gates", () => {
	it("fails closed on non-AFK tasks, non-running tasks, unapproved/archived/non-autonomous flows, mismatched tasks, or unmet deps", async () => {
		const cases: Array<{ label: string; flow: Flow; task: Task; match: RegExp }> = [
			{
				label: "human task",
				flow: makeFlow({ tasks: [makeTask({ mode: "human" })] }),
				task: makeTask({ mode: "human" }),
				match: /requires "afk"/,
			},
			{
				label: "todo task",
				flow: makeFlow({ tasks: [makeTask({ status: "todo" })] }),
				task: makeTask({ status: "todo" }),
				match: /requires confirmed "running"/,
			},
			{
				label: "unapproved plan",
				flow: makeFlow({ approved: false }),
				task: makeTask(),
				match: /not approved/,
			},
			{
				label: "archived plan",
				flow: makeFlow({ archived: true }),
				task: makeTask(),
				match: /archived/,
			},
			{
				label: "guided mode",
				flow: makeFlow({ mode: "guided" }),
				task: makeTask(),
				match: /requires "autonomous"/,
			},
			{
				label: "definition mismatch",
				flow: makeFlow({ tasks: [makeTask({ title: "Different title" })] }),
				task: makeTask(),
				match: /does not match/,
			},
			{
				label: "unmet dependency",
				flow: makeFlow({
					tasks: [
						makeTask({ id: "dep-1", status: "review", areas: ["src/dep.ts"] }),
						makeTask({ id: "t1", dependsOn: ["dep-1"] }),
					],
				}),
				task: makeTask({ id: "t1", dependsOn: ["dep-1"] }),
				match: /unmet dependency "dep-1"/,
			},
		];

		for (const testCase of cases) {
			const { ctx } = createTestContext(testCase.flow);
			const h = createDeps();
			const result = await createExecutor(h.deps)(testCase.task, ctx);
			expect(result.ok, testCase.label).toBe(false);
			expect(result.evidence.join("\n"), testCase.label).toMatch(testCase.match);
			expect(h.isolateWorkspace).not.toHaveBeenCalled();
			expect(h.runnerExecute).not.toHaveBeenCalled();
		}
	});

	it("enforces AGY prohibition, budget limits, abort signal, and registry permission/tool gates", async () => {
		const { ctx } = createTestContext(makeFlow());

		// AGY-only mode disables native nightshift specialists
		const agyOnly = new SpecialistSession();
		agyOnly.mode = "only";
		const hAgy = createDeps({ specialists: agyOnly });
		const rAgy = await createExecutor(hAgy.deps)(makeTask(), ctx);
		expect(rAgy.ok).toBe(false);
		expect(rAgy.evidence[0]).toContain("AGY");
		expect(hAgy.isolateWorkspace).not.toHaveBeenCalled();

		// Exhausted session limit
		const hLimit = createDeps({ sessionLimitMessage: () => "Session budget cap reached" });
		const rLimit = await createExecutor(hLimit.deps)(makeTask(), ctx);
		expect(rLimit.ok).toBe(false);
		expect(rLimit.evidence[0]).toContain("Session budget cap reached");

		// Exhausted token budget
		const hBudget = createDeps({ remaining: () => ({ maxTotalTokens: 0, maxCostUsd: 1 }) });
		const rBudget = await createExecutor(hBudget.deps)(makeTask(), ctx);
		expect(rBudget.ok).toBe(false);
		expect(rBudget.evidence[0]).toContain("Token budget exhausted");

		// Aborted context signal
		const abortController = new AbortController();
		abortController.abort();
		const aborted = createTestContext(makeFlow(), { signal: abortController.signal });
		const hAbort = createDeps();
		const rAbort = await createExecutor(hAbort.deps)(makeTask(), aborted.ctx);
		expect(rAbort.ok).toBe(false);
		expect(rAbort.evidence[0]).toContain("aborted");

		// Unsafe reviewer with write tools
		const badRegistry = new HarnessRegistry({
			cwd: HOST_CWD,
			builtins: [
				CODING_SUB_HARNESS,
				VERIFY_SUB_HARNESS,
				{ ...REVIEWER_SUB_HARNESS, tools: { kind: "preset", preset: "coding" } },
			],
		});
		const hBadReg = createDeps({ registry: badRegistry });
		const rBadReg = await createExecutor(hBadReg.deps)(makeTask(), ctx);
		expect(rBadReg.ok).toBe(false);
		expect(rBadReg.evidence[0]).toContain("must not have write or edit tools");
	});
});

describe("workspace and sandbox isolation enforcement", () => {
	it("fails closed when sandbox is omitted or reports unavailable, without host write fallback", async () => {
		const { ctx } = createTestContext(makeFlow());

		const noSandbox = createDeps({ sandbox: undefined });
		const rMissing = await createExecutor(noSandbox.deps)(makeTask(), ctx);
		expect(rMissing.ok).toBe(false);
		expect(rMissing.evidence[0]).toContain("refusing host execution");
		expect(noSandbox.isolateWorkspace).not.toHaveBeenCalled();

		const unavailableSandbox: NightshiftSandbox = {
			check: vi.fn(async () => ({ ok: false as const, reason: "container daemon unreachable" })),
			runCommand: vi.fn(),
		};
		const hUnavail = createDeps({ sandbox: unavailableSandbox });
		const rUnavail = await createExecutor(hUnavail.deps)(makeTask(), ctx);
		expect(rUnavail.ok).toBe(false);
		expect(rUnavail.evidence[0]).toContain("container daemon unreachable");
		expect(hUnavail.runnerExecute).not.toHaveBeenCalled();
		expect(hUnavail.releaseIsolation).toHaveBeenCalledTimes(1);
	});

	it("never dispatches to the native runner with absent, empty or incomplete sandbox tools", async () => {
		const { ctx } = createTestContext(makeFlow());
		const h = createDeps();
		const sandbox = h.sandbox;
		expect.assert(sandbox?.createTools);
		const incomplete = sandbox.createTools(ISOLATED_CWD).filter((tool) => tool.name !== "read");
		for (const createTools of [undefined, () => [], () => incomplete]) {
			const result = await createExecutor({ ...h.deps, sandbox: { ...sandbox, createTools } })(makeTask(), ctx);
			expect(result.ok).toBe(false);
			expect(result.evidence.join(" ")).toMatch(/sandbox (dispatcher|tool)/i);
		}
		expect(h.runnerExecute).not.toHaveBeenCalled();
	});

	it("rejects linked, dirty and branch checkouts before creating tools", async () => {
		const { ctx } = createTestContext(makeFlow());
		const h = createDeps();
		for (const output of ["", " M file\n", "refs/heads/main"]) {
			h.runCommand.mockResolvedValueOnce({ code: output ? 0 : 1, output });
			const result = await createExecutor(h.deps)(makeTask(), ctx);
			expect(result.evidence[0]).toContain("detached checkout");
		}
		expect(h.sandbox?.createTools).not.toHaveBeenCalled();
	});

	it("uses sandbox manifests for default verification without opening the checkout on the host", async () => {
		const { ctx } = createTestContext(makeFlow());
		const h = createDeps();
		h.runCommand
			.mockResolvedValueOnce({ code: 0, output: "" })
			.mockResolvedValueOnce({ code: 0, output: INITIAL_SHA })
			.mockResolvedValueOnce({
				code: 0,
				output: JSON.stringify([
					JSON.stringify({ scripts: { check: "local-check" } }),
					null,
					null,
					null,
					"",
					null,
					null,
					null,
				]),
			});
		const result = await createExecutor({ ...h.deps, detectVerification: undefined })(makeTask(), ctx);
		expect(result.ok).toBe(true);
		expect(h.runCommand).toHaveBeenCalledWith("pnpm check", ISOLATED_CWD, expect.any(AbortSignal));
	});

	it("rejects host checkout or subdirectory paths returned by isolateWorkspace", async () => {
		const { ctx } = createTestContext(makeFlow());

		for (const badPath of [HOST_CWD, `${HOST_CWD}/nested`, "/tmp", "relative/worktree"]) {
			const h = createDeps({ isolateWorkspace: async () => [badPath] });
			const result = await createExecutor(h.deps)(makeTask(), ctx);
			expect(result.ok).toBe(false);
			expect(result.evidence[0]).toContain("refusing host fallback");
			expect(h.runnerExecute).not.toHaveBeenCalled();
			expect(h.releaseIsolation).toHaveBeenCalledTimes(1);
		}
	});
});

describe("isolated TDD, verification, review, and integration execution", () => {
	it("runs fresh coding, parallel verify+review, and sandboxed integration checks in isolated worktree and retains workspace", async () => {
		const { ctx } = createTestContext(makeFlow());
		const h = createDeps();
		h.specialists.limit = 2;

		const result = await createExecutor(h.deps)(makeTask(), ctx);

		expect(result.ok).toBe(true);
		expect(h.requireIsolation).toHaveBeenCalledTimes(1);
		expect(h.releaseIsolation).toHaveBeenCalledTimes(1);
		expect(h.remember).toHaveBeenCalledWith([ISOLATED_CWD], ctx);
		expect(h.addUsage).toHaveBeenCalledTimes(2);

		expect(h.runnerExecute).toHaveBeenCalledTimes(2);
		const [codingReq, codingOpts] = h.runnerExecute.mock.calls[0];
		expect(codingReq.kind).toBe("single");
		if (codingReq.kind === "single") {
			expect(codingReq.task.harnessId).toBe("coding");
			expect(codingReq.task.cwd).toBe(ISOLATED_CWD);
			expect(codingReq.task.sessionKey).toBeUndefined();
			expect(codingReq.task.task).toContain("TDD");
			expect(codingReq.task.task).toContain("NEVER run git commit");
		}
		expect(codingOpts?.cwd).toBe(ISOLATED_CWD);
		expect(codingOpts?.routing).toMatchObject({
			pinned: true,
			policy: { enabled: false, models: [] },
			health: h.routing.health,
		});
		expect(codingOpts?.approvedModels?.get("coding")).toMatchObject({
			provider: DEFAULT_MODEL.provider,
			id: DEFAULT_MODEL.id,
		});
		expect(h.sandbox?.createTools).toHaveBeenCalledWith(ISOLATED_CWD);
		expect(codingOpts?.sandboxTools?.map((tool) => tool.name)).toEqual(BUILTIN_CODING_TOOLS);
		expect(h.runnerExecute.mock.calls[1][1]?.sandboxTools).toBe(codingOpts?.sandboxTools);

		const [checkReq] = h.runnerExecute.mock.calls[1];
		expect(checkReq.kind).toBe("parallel");
		if (checkReq.kind === "parallel") {
			expect(checkReq.concurrency).toBe(2);
			expect(checkReq.tasks.map((t) => t.harnessId)).toEqual(["verify", "reviewer"]);
			expect(checkReq.tasks.every((t) => t.cwd === ISOLATED_CWD && t.sessionKey === undefined)).toBe(true);
		}

		expect(h.runCommand).toHaveBeenCalledWith("npm run check", ISOLATED_CWD, expect.any(AbortSignal));

		const joined = result.evidence.join("\n");
		expect(joined).toContain(`workspace: ${ISOLATED_CWD}`);
		expect(joined).toContain("sandbox: docker-isolated");
		expect(joined).toContain("integration checks (round 1): passed");
		expect(joined).toContain("changes: 1 file(s)");
	});

	it("retries bounded fresh fix round on review/check failure and stops at maxFixRounds cap", async () => {
		const { ctx } = createTestContext(makeFlow());
		let reviewCalls = 0;

		const hSuccess = createDeps({
			maxFixRounds: 1,
			runnerExecute: async (request) => {
				if (request.kind === "single") {
					return {
						mode: "single",
						results: [completedResult("coding", "Updated code and tests.")],
						usage: makeUsage(),
					};
				}
				reviewCalls++;
				return {
					mode: "parallel",
					results: [
						completedResult("verify", "vitest: exit 0"),
						completedResult(
							"reviewer",
							reviewCalls === 1
								? '<review verdict="request_changes">Add edge-case test for empty criteria.</review>'
								: '<review verdict="approve">Edge-case test added; looks good.</review>',
						),
					],
					usage: makeUsage(),
				};
			},
		});

		const res = await createExecutor(hSuccess.deps)(makeTask(), ctx);
		expect(res.ok).toBe(true);
		expect(hSuccess.runnerExecute).toHaveBeenCalledTimes(4);
		const [fixReq] = hSuccess.runnerExecute.mock.calls[2];
		expect(fixReq.kind).toBe("single");
		if (fixReq.kind === "single") {
			expect(fixReq.task.phase).toBe("fix-1");
			expect(fixReq.task.sessionKey).toBeUndefined();
			expect(fixReq.task.task).toContain("Add edge-case test for empty criteria");
		}

		// Exceeding maxFixRounds fails closed cleanly
		const hCap = createDeps({
			maxFixRounds: 1,
			runnerExecute: async (request) => {
				if (request.kind === "single") {
					return { mode: "single", results: [completedResult("coding", "Attempted fix")], usage: makeUsage() };
				}
				return {
					mode: "parallel",
					results: [
						completedResult("verify", "vitest: exit 0"),
						completedResult("reviewer", '<review verdict="request_changes">Still missing guard.</review>'),
					],
					usage: makeUsage(),
				};
			},
		});
		const capRes = await createExecutor(hCap.deps)(makeTask(), ctx);
		expect(capRes.ok).toBe(false);
		expect(hCap.runnerExecute).toHaveBeenCalledTimes(4);
		expect(capRes.evidence.join("\n")).toContain("fix-round cap reached");
	});

	it("fails closed when HEAD changes (forbidden commit), when no verification commands are detected, or when verify/review gates fail", async () => {
		const { ctx } = createTestContext(makeFlow());

		// Worker mutates HEAD (commit/merge)
		const headRef = { current: INITIAL_SHA };
		const hCommit = createDeps({
			headRef,
			runnerExecute: async (request) => {
				if (request.kind === "single") {
					headRef.current = CHANGED_SHA;
					return {
						mode: "single",
						results: [completedResult("coding", "Committed changes.")],
						usage: makeUsage(),
					};
				}
				throw new Error("Should not reach verify/review after HEAD changed");
			},
		});
		const rCommit = await createExecutor(hCommit.deps)(makeTask(), ctx);
		expect(rCommit.ok).toBe(false);
		expect(rCommit.evidence.join("\n")).toContain("HEAD changed");
		expect(hCommit.runnerExecute).toHaveBeenCalledTimes(1);

		// No detected verification commands fails closed
		const hNoVerify = createDeps({ maxFixRounds: 0, detectVerification: () => [] });
		const rNoVerify = await createExecutor(hNoVerify.deps)(makeTask(), ctx);
		expect(rNoVerify.ok).toBe(false);
		expect(rNoVerify.evidence.join("\n")).toContain("no detected verification commands");

		// Verify report without exit code fails closed
		const hWeakVerify = createDeps({
			maxFixRounds: 0,
			runnerExecute: async (request) => {
				if (request.kind === "single") {
					return { mode: "single", results: [completedResult("coding", "Done")], usage: makeUsage() };
				}
				return {
					mode: "parallel",
					results: [
						completedResult("verify", "Looks fine to me"),
						completedResult("reviewer", '<review verdict="approve">OK</review>'),
					],
					usage: makeUsage(),
				};
			},
		});
		const rWeakVerify = await createExecutor(hWeakVerify.deps)(makeTask(), ctx);
		expect(rWeakVerify.ok).toBe(false);
		expect(rWeakVerify.evidence.join("\n")).toContain("verify report lacks exit evidence");
	});

	it("redacts secrets and bounds evidence output on failures", async () => {
		const { ctx } = createTestContext(makeFlow());
		const h = createDeps({
			maxFixRounds: 0,
			checkCommandResult: {
				code: 1,
				output:
					"\u001b[31mError\u001b[0m sk-proj-abcdefghijklmnopqrstuvwxyz123456 ghp_abcdefghijklmnopqrstuvwxyz123456 API_KEY=super_secret_token_value_123456",
			},
		});

		const result = await createExecutor(h.deps)(makeTask(), ctx);
		expect(result.ok).toBe(false);
		expect(result.evidence.length).toBeLessThanOrEqual(24);
		for (const item of result.evidence) {
			expect(item.length).toBeLessThanOrEqual(1_000);
			expect(item).not.toContain("\u001b[");
		}
		const joined = result.evidence.join("\n");
		expect(joined).toContain("[REDACTED_SECRET:openai-key]");
		expect(joined).toContain("[REDACTED_SECRET:github-token]");
		expect(joined).toContain("[REDACTED_SECRET:env-secret]");
		expect(joined).not.toContain("sk-proj-");
		expect(joined).not.toContain("ghp_");
		expect(joined).not.toContain("super_secret_token_value_123456");
	});

	it("delegates to sandbox.runHarness when provided and stops on uncertainEffects or mid-loop budget exhaustion", async () => {
		const { ctx } = createTestContext(makeFlow());

		// sandbox.runHarness takes precedence over runner.execute and still charges usage
		const runHarness = vi.fn(async (request: InvokeHarnessRequest): Promise<InvokeHarnessOutcome> => {
			if (request.kind === "single") {
				return { mode: "single", results: [completedResult("coding", "Done")], usage: makeUsage(50, 0.005) };
			}
			return {
				mode: "parallel",
				results: [
					completedResult("verify", "npm run check: exit 0"),
					completedResult("reviewer", '<review verdict="approve">Clean.</review>'),
				],
				usage: makeUsage(50, 0.005),
			};
		});
		const hSandboxHarness = createDeps({
			sandbox: {
				check: vi.fn(async () => ({ ok: true as const, label: "custom-sandbox" })),
				runCommand: vi.fn(async (cmd: string) => {
					if (cmd === "git rev-parse --verify HEAD") return { code: 0, output: INITIAL_SHA };
					if (cmd.includes("ls-files") && cmd.includes("sha256"))
						return { code: 0, output: `${INITIAL_FINGERPRINT}\n` };
					return { code: 0, output: "" };
				}),
				runHarness,
			},
		});
		const rSandboxHarness = await createExecutor(hSandboxHarness.deps)(makeTask(), ctx);
		expect(rSandboxHarness.ok).toBe(true);
		expect(runHarness).toHaveBeenCalledTimes(2);
		expect(hSandboxHarness.runnerExecute).not.toHaveBeenCalled();
		expect(hSandboxHarness.addUsage).toHaveBeenCalledTimes(2);

		// Coding uncertainEffects fails closed before verify/review
		const hUncertain = createDeps({
			runnerExecute: async () => ({
				mode: "single",
				results: [completedResult("coding", "Partial", { uncertainEffects: true })],
				usage: makeUsage(),
			}),
		});
		const rUncertain = await createExecutor(hUncertain.deps)(makeTask(), ctx);
		expect(rUncertain.ok).toBe(false);
		expect(hUncertain.runnerExecute).toHaveBeenCalledTimes(1);
		expect(rUncertain.evidence.join("\n")).toContain("uncertain shell effects");

		// Budget exhausted after coding stops before verify/review
		let remainingTokens = 1000;
		const hMidBudget = createDeps({
			remaining: () => ({ maxTotalTokens: remainingTokens, maxCostUsd: 5 }),
			runnerExecute: async (request) => {
				if (request.kind === "single") {
					remainingTokens = 0;
					return { mode: "single", results: [completedResult("coding", "Done")], usage: makeUsage() };
				}
				throw new Error("Should not dispatch verify/review after budget exhaustion");
			},
		});
		const rMidBudget = await createExecutor(hMidBudget.deps)(makeTask(), ctx);
		expect(rMidBudget.ok).toBe(false);
		expect(hMidBudget.runnerExecute).toHaveBeenCalledTimes(1);
		expect(rMidBudget.evidence.join("\n")).toContain("Token budget exhausted");
	});

	it("rejects worktree mutations during verify/review or integration checks even when HEAD is unchanged", async () => {
		const { ctx } = createTestContext(makeFlow());

		// Worktree changes during verify/review (HEAD stays INITIAL_SHA)
		const verifyFp = { current: INITIAL_FINGERPRINT };
		const hVerifyMutate = createDeps({
			maxFixRounds: 0,
			fingerprintRef: verifyFp,
			runnerExecute: async (request) => {
				if (request.kind === "single") {
					return { mode: "single", results: [completedResult("coding", "Done")], usage: makeUsage() };
				}
				verifyFp.current = CHANGED_FINGERPRINT;
				return {
					mode: "parallel",
					results: [
						completedResult("verify", "vitest: exit 0"),
						completedResult("reviewer", '<review verdict="approve">OK</review>'),
					],
					usage: makeUsage(),
				};
			},
		});
		const rVerifyMutate = await createExecutor(hVerifyMutate.deps)(makeTask(), ctx);
		expect(rVerifyMutate.ok).toBe(false);
		expect(rVerifyMutate.evidence.join("\n")).toContain("worktree changed during verification or review");

		// Worktree changes during integration checks (HEAD stays INITIAL_SHA)
		const checkFp = { current: INITIAL_FINGERPRINT };
		const hCheckMutate = createDeps({ maxFixRounds: 0, fingerprintRef: checkFp });
		const baseRunCommand = hCheckMutate.runCommand.getMockImplementation();
		expect.assert(baseRunCommand);
		hCheckMutate.runCommand.mockImplementation(async (command: string) => {
			if (command === "npm run check") {
				checkFp.current = CHANGED_FINGERPRINT;
				return { code: 0, output: "formatted files" };
			}
			return baseRunCommand(command);
		});
		const rCheckMutate = await createExecutor(hCheckMutate.deps)(makeTask(), ctx);
		expect(rCheckMutate.ok).toBe(false);
		expect(rCheckMutate.evidence.join("\n")).toContain("worktree changed during integration checks");
	});

	it("binds resolved worker destinations through confirmation and rejects mismatches or mixed models", async () => {
		const { ctx } = createTestContext(makeFlow());
		const h = createDeps({ maxFixRounds: 0 });
		const prepared = createExecutor(h.deps).prepare(ctx);
		expect.assert(prepared);
		expect(prepared.description).toContain(`coding: ${DEFAULT_MODEL.provider}/${DEFAULT_MODEL.id}`);

		// Mismatched actual model reported by worker fails closed
		const hWrongModel = createDeps({
			maxFixRounds: 0,
			runnerExecute: async () => ({
				mode: "single",
				results: [completedResult("coding", "Done", { model: "openai/gpt-5" })],
				usage: makeUsage(),
			}),
		});
		const rWrongModel = await createExecutor(hWrongModel.deps)(makeTask(), ctx);
		expect(rWrongModel.ok).toBe(false);
		expect(rWrongModel.evidence.join("\n")).toContain("Unexpected worker destination");

		// Mixed models during a worker run fails closed
		const hMixed = createDeps({
			maxFixRounds: 0,
			runnerExecute: async () => ({
				mode: "single",
				results: [completedResult("coding", "Done", { mixedModels: true })],
				usage: makeUsage(),
			}),
		});
		const rMixed = await createExecutor(hMixed.deps)(makeTask(), ctx);
		expect(rMixed.ok).toBe(false);
		expect(rMixed.evidence.join("\n")).toContain("Unexpected worker destination");
	});

	it("enforces optional mutationCheck gate (blocks surviving mutations, accepts killed mutations)", async () => {
		const { ctx } = createTestContext(makeFlow());

		const hSurvived = createDeps({ maxFixRounds: 0 });
		hSurvived.deps.mutationCheck = async () => ({
			kind: "survived",
			mutation: { kind: "equality_flip", line: 10, original: "a === b", mutated: "a !== b", mutatedSource: "" },
			detail: "Mutation SURVIVED at line 10",
		});
		const rSurvived = await createExecutor(hSurvived.deps)(makeTask(), ctx);
		expect(rSurvived.ok).toBe(false);
		expect(rSurvived.evidence.join("\n")).toContain("weak tests: Mutation SURVIVED at line 10");

		const hKilled = createDeps({ maxFixRounds: 0 });
		hKilled.deps.mutationCheck = async () => ({
			kind: "killed",
			mutation: { kind: "equality_flip", line: 10, original: "a === b", mutated: "a !== b", mutatedSource: "" },
			detail: "Mutation killed at line 10",
		});
		const rKilled = await createExecutor(hKilled.deps)(makeTask(), ctx);
		expect(rKilled.ok).toBe(true);
		expect(rKilled.evidence.join("\n")).toContain("Mutation killed at line 10");
	});
});
