import type * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { fauxProvider } from "@earendil-works/pi-ai";
import type * as codingAgent from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as agy from "../src/agy.ts";
import { ProviderHealthTracker } from "../src/failover.ts";
import { AGY_SUB_HARNESS } from "../src/presets.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { runSubHarness, SubHarnessRunner } from "../src/runner.ts";
import { ONLY_MESSAGE, SpecialistSession } from "../src/specialists.ts";
import type { TokenBudgetSpec } from "../src/types.ts";

const { spawn, prompt, abort } = vi.hoisted(() => ({
	spawn: vi.fn<(path: string, args: string[], options: childProcess.SpawnOptions) => MockChild>(),
	prompt: vi.fn<(task: string) => Promise<void>>(),
	abort: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof childProcess>()),
	spawn,
}));

// Keep native scheduling real, but never load extensions, credentials or a model runtime.
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	DefaultResourceLoader: class {
		async reload() {}
	},
	SessionManager: { inMemory: vi.fn() },
	SettingsManager: (await importOriginal<typeof codingAgent>()).SettingsManager,
	createAgentSession: async ({ settingsManager }: codingAgent.CreateAgentSessionOptions) => ({
		session: {
			settingsManager,
			bindExtensions: vi.fn(),
			extensionRunner: { getModelRegistry: () => ({}) },
			subscribe: () => vi.fn(),
			getLastAssistantText: () => "private native output",
			prompt,
			abort,
			dispose: vi.fn(),
		},
	}),
}));

class MockChild extends EventEmitter {
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
}

const external = { harnessId: "agy", task: "Update the parser tests" };
const single = { kind: "single", task: external } as const;
const native = { harnessId: "general", task: "Plan" };

function setup() {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lyra-specialists-")));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "workspace");
	mkdirSync(cwd);
	// The launcher revalidates the file before calling the mocked spawn.
	const executable = join(root, "agy");
	writeFileSync(executable, "", { mode: 0o700 });
	vi.stubEnv("LYRA_AGY_PATH", executable);
	vi.stubEnv("LYRA_MODEL_FAST", undefined);
	const find = vi.spyOn(agy, "findAgy").mockReturnValue(executable);
	const registry = new HarnessRegistry({ cwd, agentDir: cwd });
	const session = new SpecialistSession();
	const runner = new SubHarnessRunner(registry, session);
	const confirm = vi
		.fn<(title: string, message: string, signal: AbortSignal) => Promise<boolean>>()
		.mockResolvedValue(true);
	const check = vi.fn<() => string | undefined>();
	const remaining = vi.fn<() => TokenBudgetSpec>(() => ({}));
	const options = {
		cwd,
		agentDir: cwd,
		defaultModel: fauxProvider().getModel(),
		agy: { origin: "direct" as const, check, confirm },
		routing: {
			policy: { enabled: true, models: ["faux/backup"], allowPaid: true, allowCrossProvider: true },
			health: new ProviderHealthTracker(),
			remaining,
			notify: vi.fn(),
		},
	};
	return { session, runner, registry, options, executable, find, confirm, check, remaining };
}

function reply(stdout: string, stderr = "", code = 0) {
	spawn.mockImplementation(() => {
		const child = new MockChild();
		queueMicrotask(() => {
			child.stdout.end(stdout);
			child.stderr.end(stderr);
			child.emit("close", code);
		});
		return child;
	});
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});

describe("session-wide specialist scheduling", () => {
	it.each([
		{ limit: 1, expected: 1 },
		{ limit: 2, expected: 2 },
		{ limit: Infinity, expected: 5 }, // One explicit worker plus the default batch of four.
	])("shares limit $limit across runners without overriding batch caps", async ({ limit, expected }) => {
		const { session, runner, registry, options } = setup();
		session.limit = limit;
		const other = new SubHarnessRunner(registry, session);
		const gate = Promise.withResolvers<void>();
		let active = 0;
		let peak = 0;
		prompt.mockImplementation(async () => {
			peak = Math.max(peak, ++active);
			await gate.promise;
			active--;
		});
		const tasks = [native, native, native, native, native];
		const first = runner.execute({ kind: "parallel", tasks, concurrency: 1 }, options);
		const second = other.execute({ kind: "parallel", tasks }, options);
		await setImmediate();
		expect(active).toBe(expected);
		gate.resolve();
		const outcomes = await Promise.all([first, second]);
		expect(peak).toBe(expected);
		expect(prompt).toHaveBeenCalledTimes(10);
		for (const outcome of outcomes) expect(outcome.results.every((result) => result.kind === "completed")).toBe(true);
	});

	it("drains on a raised cap and retains active permits through a session reset", async () => {
		const session = new SpecialistSession();
		session.limit = 1;
		session.mode = "only";
		const first = await session.acquire("general", session.signal);
		const next = session.acquire("coding", session.signal);
		session.limit = 2;
		const second = await next;
		const queued = session.acquire("agy", session.signal);
		const old = session.signal;
		session.reset();
		expect(old.aborted).toBe(true);
		expect(await queued).toBeUndefined();
		expect(session.mode).toBe("off");
		expect(session.limit).toBe(Infinity);
		const writer = session.acquire("agy", session.signal);
		first?.();
		expect(session.externalActive).toBe(false);
		second?.();
		expect(session.externalActive).toBe(true);
		(await writer)?.();
		expect(session.externalActive).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"queues AGY behind native work, blocks later readers, and holds exclusivity until the cancelled child closes",
		async () => {
			const { session, runner, options, confirm } = setup();
			const release = await session.acquire("general", session.signal);
			const child = new MockChild();
			spawn.mockReturnValue(child);
			const writer = runner.execute(single, options);
			const reader = runner.execute({ kind: "single", task: native }, options);
			await setImmediate();
			expect(confirm).not.toHaveBeenCalled();
			expect(prompt).not.toHaveBeenCalled();
			release?.();
			await setImmediate();
			expect(spawn).toHaveBeenCalledOnce();
			session.cancelAgy();
			await setImmediate();
			expect(child.stdout.destroyed).toBe(true);
			expect(session.externalActive).toBe(true);
			expect(prompt).not.toHaveBeenCalled();
			child.emit("close", null);
			expect((await writer).results[0].kind).toBe("aborted");
			expect((await reader).results[0].kind).toBe("completed");
			expect(session.externalActive).toBe(false);
		},
	);

	it("removes an aborted queued writer immediately so readers need not wait for existing work", async () => {
		const { session, runner, options, confirm } = setup();
		const release = await session.acquire("general", session.signal);
		const controller = new AbortController();
		const writer = runner.execute(single, { ...options, signal: controller.signal });
		const reader = runner.execute({ kind: "single", task: native }, options);
		controller.abort();
		expect((await writer).results[0].kind).toBe("aborted");
		expect((await reader).results[0].kind).toBe("completed");
		expect(confirm).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
		release?.();
	});

	it.each(["parent", "reset"])("aborts both active and pending tasks on %s cancellation", async (source) => {
		const { session, runner, options, confirm } = setup();
		const controller = new AbortController();
		const gate = Promise.withResolvers<void>();
		prompt.mockReturnValueOnce(gate.promise);
		const batch = runner.execute(
			{ kind: "parallel", tasks: [native, external, native] },
			{ ...options, signal: controller.signal },
		);
		await setImmediate();
		if (source === "parent") controller.abort();
		else session.reset();
		gate.resolve();
		expect((await batch).results.map((result) => result.kind)).toEqual(["aborted", "aborted", "aborted"]);
		expect(abort).toHaveBeenCalledOnce();
		expect(prompt).toHaveBeenCalledOnce();
		expect(confirm).not.toHaveBeenCalled();
	});

	it("/agy cancel targets pending AGY work, not native siblings in the same batch", async () => {
		const { session, runner, options, confirm } = setup();
		const gate = Promise.withResolvers<void>();
		prompt.mockReturnValueOnce(gate.promise);
		const batch = runner.execute(
			{ kind: "parallel", tasks: [native, external, native, external], concurrency: 2 },
			options,
		);
		await setImmediate();
		expect(prompt).toHaveBeenCalledOnce();
		session.cancelAgy();
		gate.resolve();
		expect((await batch).results.map((result) => result.kind)).toEqual([
			"completed",
			"aborted",
			"completed",
			"aborted",
		]);
		expect(abort).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
	});
});

describe("AGY authorization", () => {
	it("enforces session deny on direct and routed calls without blocking native work", async () => {
		const { session, runner, options, confirm } = setup();
		session.mode = "on";
		const release = await session.acquire("general", session.signal);
		const pending = runner.execute(single, options);
		await setImmediate();
		expect(session.agyStatus).toBe("queued");
		session.agyPermission = "deny";
		expect((await pending).results[0].kind).toBe("aborted");
		release?.();
		session.cancelAgy();
		for (const origin of ["direct", "router"] as const) {
			const outcome = await runner.execute(single, { ...options, agy: { ...options.agy, origin } });
			expect(outcome.results[0].kind).toBe("aborted");
		}
		expect(confirm).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
		expect((await runner.execute({ kind: "single", task: native }, options)).results[0].kind).toBe("completed");
	});

	it("requires a trusted session runner, the external preset and explicit permission", async () => {
		const { runner, options, confirm } = setup();
		const restricted = new SubHarnessRunner(new HarnessRegistry({ ...options, allowedTools: new Set(["read"]) }));
		expect(await runSubHarness(AGY_SUB_HARNESS, external.task, options)).toMatchObject({ kind: "failed" });
		expect((await restricted.execute(single, options)).results[0]).toMatchObject({
			error: expect.stringContaining("unavailable"),
		});
		for (const overrides of [{ agy: undefined }, { cwd: undefined }, { sessionKey: "warm" }]) {
			expect((await runner.execute(single, { ...options, ...overrides })).results[0].kind).toBe("failed");
		}
		for (const overrides of [
			{ cwd: options.cwd },
			{ sessionKey: "warm" },
			{ task: "--help" },
			{ task: `ghp_${"a".repeat(30)}` },
		]) {
			const result = await runner.execute({ kind: "single", task: { ...external, ...overrides } }, options);
			expect(result.results[0]).toMatchObject({ kind: "failed", task: "[external task]" });
		}
		expect(confirm).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
	});

	it("blocks router requests by default and requires fresh consent even when enabled", async () => {
		const { session, runner, options, confirm } = setup();
		const routed = { ...options, agy: { ...options.agy, origin: "router" as const } };
		expect((await runner.execute(single, routed)).results[0]).toMatchObject({
			error: expect.stringContaining("routing is off"),
		});
		expect(confirm).not.toHaveBeenCalled();
		confirm.mockResolvedValue(false);
		for (const mode of ["on", "only"] as const) {
			session.mode = mode;
			const outcome = await runner.execute(
				{ kind: "chain", steps: [{ ...external, maxRetries: 3 }, native] },
				routed,
			);
			expect(outcome.results).toMatchObject([
				{ kind: "failed", attempts: 1, error: expect.stringContaining("denied") },
			]);
		}
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(spawn).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
	});

	it("does not substitute native or restricted roles in only mode, even for queued requests", async () => {
		const { session, runner, options, confirm } = setup();
		const release = await session.acquire("agy", session.signal);
		const batch = runner.execute(
			{ kind: "parallel", tasks: [native, { harnessId: "research", task: "Read" }] },
			options,
		);
		session.mode = "only";
		release?.();
		for (const result of (await batch).results) expect(result).toMatchObject({ kind: "failed", error: ONLY_MESSAGE });
		expect(confirm).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
	});

	it.each([{ maxTotalTokens: 1000 }, { maxCostUsd: 1 }])(
		"rejects finite budgets before and after confirmation: %o",
		async (budget) => {
			const { runner, options, remaining, confirm } = setup();
			remaining.mockReturnValue(budget);
			const blocked = { kind: "failed", error: expect.stringContaining("finite session") };
			expect((await runner.execute(single, options)).results[0]).toMatchObject(blocked);
			expect(confirm).not.toHaveBeenCalled();
			remaining.mockReturnValueOnce({});
			expect((await runner.execute(single, options)).results[0]).toMatchObject(blocked);
			expect(confirm).toHaveBeenCalledOnce();
			expect(spawn).not.toHaveBeenCalled();
		},
	);

	it("rechecks host policy, executable identity and cancellation after approval", async () => {
		const { runner, session, options, executable, check, find, confirm } = setup();
		check.mockReturnValueOnce(undefined).mockReturnValueOnce("writer active");
		expect((await runner.execute(single, options)).results[0]).toMatchObject({ error: "writer active" });
		find.mockReturnValueOnce(executable).mockReturnValueOnce("/different/agy");
		expect((await runner.execute(single, options)).results[0]).toMatchObject({ error: agy.AGY_MISSING });
		confirm.mockImplementationOnce(async () => {
			session.cancelAgy();
			return true;
		});
		expect((await runner.execute(single, options)).results[0].kind).toBe("aborted");
		expect(confirm).toHaveBeenCalledTimes(3);
		expect(spawn).not.toHaveBeenCalled();
	});
});

describe.skipIf(process.platform === "win32")("AGY subprocess via the session runner", () => {
	it("keeps each admitted timeout fixed through consent and holds the permit until close", async () => {
		const { session, runner, options, confirm } = setup();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			session.agyTimeoutMs = 900_000;
			const child = new MockChild();
			spawn.mockReturnValue(child);
			confirm.mockImplementationOnce(async () => {
				expect(session.agyStatus).toBe("pending (limit 15m)");
				session.agyTimeoutMs = 60_000;
				return true;
			});
			const result = runner.execute(single, options);
			await setImmediate();
			expect(spawn.mock.calls[0][1]).toContain("15m");
			expect(session.agyStatus).toBe("running (limit 15m)");
			vi.advanceTimersByTime(899_999);
			expect(child.stdout.destroyed).toBe(false);
			vi.advanceTimersByTime(1);
			expect(session.agyStatus).toBe("stopping (limit 15m)");
			expect(session.externalActive).toBe(true);
			child.emit("close", null);
			expect((await result).results[0]).toMatchObject({ kind: "failed", error: expect.stringContaining("15m") });
			expect(session.agyStatus).toBe("idle");
			reply('{"status":"SUCCESS","response":"ok"}');
			await runner.execute(single, options);
			expect(spawn.mock.calls[1][1]).toContain("1m");
			expect(confirm).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("binds router approval to the exact text shown, even if the caller reuses the request", async () => {
		const { session, runner, options, confirm } = setup();
		session.mode = "only";
		const task = { ...external };
		confirm.mockImplementationOnce(async () => {
			task.task = "Another unapproved task";
			return true;
		});
		reply('{"status":"SUCCESS","response":"ok"}');
		const outcome = await runner.execute(
			{ kind: "single", task },
			{ ...options, agy: { ...options.agy, origin: "router" } },
		);
		expect(confirm.mock.calls[0][1]).toContain(external.task);
		expect(outcome.results[0]).toMatchObject({ kind: "completed", task: external.task });
		expect(spawn.mock.calls[0][1][1]).toBe(external.task);
	});

	it("launches only the approved task without shell, credentials, native handoffs or placeholder expansion", async () => {
		const { runner, options, executable, confirm } = setup();
		const task = "Add tests for {previous} {previous_full} {handoff_notes}";
		vi.stubEnv("LYRA_TEST_CREDENTIAL", "private");
		reply(
			JSON.stringify({
				status: "SUCCESS",
				response: "Done <handoff_note>tested</handoff_note>",
				num_turns: 2,
				usage: { input_tokens: 7, output_tokens: 3 },
			}),
		);
		const outcome = await runner.execute({ kind: "chain", steps: [native, { ...external, task }] }, options);
		expect(confirm).toHaveBeenCalledOnce();
		expect(confirm.mock.calls[0][1]).toBe(
			`${agy.AGY_NOTICE}\nExecutable: ${executable}\nWorkspace: ${options.cwd}\nActivity: pending. Wall timeout: 5m. Use /agy cancel to stop.\nExact task:\n${task}`,
		);
		expect(spawn).toHaveBeenCalledOnce();
		const [path, args, config] = spawn.mock.calls[0];
		expect(path).toBe(executable);
		expect(args).toEqual([
			"-p",
			task,
			"--output-format",
			"json",
			"--print-timeout",
			"5m",
			"--disable-slash-commands",
			"--sandbox",
		]);
		expect(config).toMatchObject({
			cwd: options.cwd,
			shell: false,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		expect(Object.keys(config.env ?? {}).sort()).toEqual(["HOME", "LANG", "PATH"]);
		expect(outcome.results[1]).toMatchObject({
			kind: "completed",
			model: "external/agy",
			turns: 2,
			handoffNote: "tested",
		});
		expect(outcome.usage).toMatchObject({ input: 7, output: 3, totalTokens: 10 });
	});

	it.each([
		{ stdout: "not JSON", stderr: "", code: 0, error: "Invalid AGY JSON" },
		{ stdout: '{"status":"SUCCESS","response":"ok"}', stderr: "Permission denied", code: 0, error: "denial" },
		{ stdout: '{"status":"SUCCESS","response":"ok"}', stderr: "", code: 1, error: "exited unsuccessfully" },
		{ stdout: '{"status":"ERROR","response":"ok"}', stderr: "", code: 0, error: "did not return SUCCESS" },
	])("stops on $error without retrying or falling back to native work", async ({ stdout, stderr, code, error }) => {
		const { runner, options, confirm } = setup();
		reply(stdout, stderr, code);
		const outcome = await runner.execute({ kind: "chain", steps: [{ ...external, maxRetries: 2 }, native] }, options);
		expect(outcome.results).toMatchObject([
			{ kind: "failed", attempts: 1, error: expect.stringContaining(error), partialOutput: "" },
		]);
		expect(confirm).toHaveBeenCalledOnce();
		expect(spawn).toHaveBeenCalledOnce();
		expect(prompt).not.toHaveBeenCalled();
		expect(options.routing.notify).not.toHaveBeenCalled();
	});
});
