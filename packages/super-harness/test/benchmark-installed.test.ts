// Exercise installed command gating and real fixture grading without Docker or provider access.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerBenchmark } from "../src/benchmark/command.ts";
import { ContainerCleanupError, runContainer } from "../src/benchmark/container.ts";
import { loadHistory, saveRun } from "../src/benchmark/history.ts";
import { tasks, tasksForSuite } from "../src/benchmark/tasks.ts";

vi.mock("../src/benchmark/container.ts", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	runContainer: vi.fn(),
}));
vi.mock("../src/benchmark/history.ts", () => ({ loadHistory: vi.fn(), saveRun: vi.fn() }));

const image = `sha256:${"a".repeat(64)}`;
const network = "bench-internal";
const container = vi.mocked(runContainer);

function fixture() {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const pi = { registerCommand, on: vi.fn(), getThinkingLevel: () => "high" };
	let busy = false;
	const hooks = {
		busy: () => busy,
		setBusy(value: boolean) {
			busy = value;
		},
		remaining: vi.fn(() => Infinity),
		remainingTokens: vi.fn(() => Infinity),
		charge: vi.fn(),
		routerPrompt: vi.fn(),
	};
	registerBenchmark(pi as unknown as ExtensionAPI, hooks);
	const ui = { confirm: vi.fn(async () => true), notify: vi.fn() };
	const ctx = { hasUI: true, model: { provider: "proxy", id: "fixture" }, ui };
	const run = (args = "installed") =>
		registerCommand.mock.calls[0][1].handler(args, ctx as unknown as ExtensionCommandContext);
	return { run, hooks, ui, ctx };
}

describe("/benchmark installed", () => {
	beforeEach(() => {
		vi.stubEnv("LYRA_BENCH_IMAGE", image);
		vi.stubEnv("LYRA_BENCH_NETWORK", network);
		container.mockReset().mockImplementation(async (_, __, task) => ({ kind: "ok", files: task.files }));
	});

	it("requires interactive approval, an uncapped session and a pinned image on a named network", async () => {
		const { run, hooks, ui, ctx } = fixture();
		ctx.hasUI = false;
		await run();
		ctx.hasUI = true;
		hooks.remaining.mockReturnValueOnce(100);
		await run();
		vi.stubEnv("LYRA_BENCH_IMAGE", "bench:latest");
		await run();
		vi.stubEnv("LYRA_BENCH_IMAGE", image);
		vi.stubEnv("LYRA_BENCH_NETWORK", "host");
		await run();
		expect(ui.confirm).not.toHaveBeenCalled();
		vi.stubEnv("LYRA_BENCH_NETWORK", network);
		ui.confirm.mockResolvedValue(false);
		await run();
		expect(ui.confirm).toHaveBeenCalledWith(
			expect.stringContaining("installed"),
			expect.stringMatching(
				/dedicated internal Docker network.*EXTERNAL billing limits.*no unrelated peers or host services/,
			),
			expect.anything(),
		);
		expect(container).not.toHaveBeenCalled();
		expect(hooks.busy()).toBe(false);
	});

	it("alternates ten pairs with only the selected settings and grades fresh workspaces outside replay history", async () => {
		const { run, hooks, ui } = fixture();
		container.mockResolvedValueOnce({ kind: "ok", files: { "coverage.js": "function covered() { return -1; }" } });
		await run();
		expect(container).toHaveBeenCalledTimes(20);
		for (const [i, [config, arm, task]] of container.mock.calls.entries()) {
			expect(config).toEqual({ image, network, provider: "proxy", model: "fixture", thinking: "high" });
			expect(arm).toBe(["pi", "lyra", "lyra", "pi"][i % 4]);
			expect(task).toBe(tasks[Math.floor(i / 2)]);
		}
		expect(ui.notify).toHaveBeenCalledWith(
			expect.stringMatching(/bug-fix-coverage \| failed \(regression\), \d+ ms \| failed, \d+ ms/),
			"info",
		);
		expect(hooks.charge).not.toHaveBeenCalled();
		expect(loadHistory).not.toHaveBeenCalled();
		expect(saveRun).not.toHaveBeenCalled();
	});

	it("rejects finite token budgets both before and after confirmation", async () => {
		const { run, hooks, ui } = fixture();
		hooks.remainingTokens.mockReturnValueOnce(100);
		await run("installed 50");
		expect(ui.confirm).not.toHaveBeenCalled();
		ui.confirm.mockImplementationOnce(async () => {
			hooks.remainingTokens.mockReturnValue(500);
			return true;
		});
		await run("installed 50");
		expect(ui.confirm).toHaveBeenCalledTimes(1);
		expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("finite session budget"), "error");
		expect(container).not.toHaveBeenCalled();
	});

	it("uses the same 50 paired fixtures for the explicitly selected installed suite", async () => {
		const { run, ui } = fixture();
		container.mockResolvedValue({ kind: "invalid", reason: "invalid file" });
		await run("installed 50");
		expect(ui.confirm).toHaveBeenCalledWith(
			expect.any(String),
			expect.stringContaining("50 paired tasks, 100 Docker runs"),
			expect.anything(),
		);
		const expanded = tasksForSuite("engineering-50-v1");
		expect(container).toHaveBeenCalledTimes(100);
		for (const [i, [, , task]] of container.mock.calls.entries()) expect(task).toBe(expanded[Math.floor(i / 2)]);
		expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("Lyra: 0/50 passed"), "info");
		expect(saveRun).not.toHaveBeenCalled();
	});

	it("requires explicit three-way confirmation and checks live caps before each CLI", async () => {
		const { run, ui, hooks } = fixture();
		for (const args of ["installed claude extra", "compare claude", "installed 50 claude claude"]) await run(args);
		expect(ui.confirm).not.toHaveBeenCalled();
		ui.confirm.mockResolvedValueOnce(false);
		await run("installed 50 claude");
		expect(ui.confirm).toHaveBeenCalledWith(
			expect.stringContaining("Claude Code"),
			expect.stringMatching(/150 Docker runs.*\n.*\n.*lyra-bench-claude/),
			expect.anything(),
		);
		expect(container).not.toHaveBeenCalled();
		container.mockImplementationOnce(async () => {
			hooks.remaining.mockReturnValue(1);
			return { kind: "invalid", reason: "invalid file" };
		});
		await run("installed claude");
		expect(container).toHaveBeenCalledTimes(1);
		expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("finite session budget"), "error");
	});

	it("rotates identical three-way trials and distinguishes sampled memory from missing metrics", async () => {
		const { run, ui, hooks } = fixture();
		container.mockImplementation(async (_, arm, task) => ({
			kind: "ok",
			files: task.files,
			sampledMaxMiB: arm === "claude" ? (task === tasks[0] ? 125 : 100) : undefined,
		}));
		await run("installed claude");
		expect(container).toHaveBeenCalledTimes(30);
		for (const [i, [config, arm, task]] of container.mock.calls.entries()) {
			expect(config).toEqual({ image, network, provider: "proxy", model: "fixture", thinking: "high" });
			expect(arm).toBe(["claude", "pi", "lyra", "pi", "lyra", "claude", "lyra", "claude", "pi"][i % 9]);
			expect(task).toBe(tasks[Math.floor(i / 3)]);
		}
		const report = ui.notify.mock.calls[0][0];
		expect(report).toMatch(/cost unknown. Peak RSS unavailable/);
		expect(report).toMatch(/Pi: .*memory: unavailable/);
		expect(report).toMatch(/Claude Code: .*memory: 125.0 MiB \(10\/10 trials sampled\)/);
		expect(report).toContain("Task | Pi | Lyra | Claude Code");
		expect(hooks.charge).not.toHaveBeenCalled();
		expect(saveRun).not.toHaveBeenCalled();
	});

	it("shares the replay lock and cancellation signal", async () => {
		const { run, hooks, ui } = fixture();
		const started = Promise.withResolvers<AbortSignal>();
		container.mockImplementationOnce(async (_, __, task, signal) => {
			started.resolve(signal);
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			return { kind: "ok", files: task.files };
		});
		const pending = run();
		const signal = await started.promise;
		expect(hooks.busy()).toBe(true);
		await run("compare");
		expect(ui.confirm).toHaveBeenCalledTimes(1);
		await run("cancel");
		await pending;
		expect(signal.aborted).toBe(true);
		expect(container).toHaveBeenCalledTimes(1);
		expect(hooks.busy()).toBe(false);
	});

	it("fails only the affected trial on invalid trial output without aborting the comparison", async () => {
		const { run, ui } = fixture();
		container.mockResolvedValueOnce({ kind: "invalid", reason: "invalid file" });
		await run();
		expect(container).toHaveBeenCalledTimes(20);
		expect(ui.notify).toHaveBeenCalledWith(
			expect.stringMatching(/bug-fix-coverage \| failed \(invalid file\), \d+ ms \| failed, \d+ ms/),
			"info",
		);
	});

	it("keeps previous results and continues after confirmed CLI failures", async () => {
		const { run, ui } = fixture();
		container
			.mockResolvedValueOnce({ kind: "failed", reason: "CLI crashed", sampledMaxMiB: 10 })
			.mockResolvedValueOnce({ kind: "failed", reason: "CLI timeout" });
		await run();
		expect(container).toHaveBeenCalledTimes(20);
		const report = ui.notify.mock.calls[0][0];
		expect(report).toMatch(/bug-fix-coverage \| failed \(CLI crashed\).*failed \(CLI timeout\)/);
		expect(report).toContain("10.0 MiB (1/10 trials sampled)");
	});

	it.each(["Docker run failed", "CLI or adapter unavailable or exited nonzero"])(
		"preserves partial results on %s",
		async (message) => {
			const { run, ui } = fixture();
			container
				.mockResolvedValueOnce({ kind: "failed", reason: "CLI crashed" })
				.mockResolvedValueOnce({ kind: "invalid", reason: "invalid file" })
				.mockResolvedValueOnce({ kind: "failed", reason: "CLI timeout" })
				.mockRejectedValueOnce(new Error(message));
			await run();
			expect(container).toHaveBeenCalledTimes(4);
			const report = ui.notify.mock.calls[0][0];
			expect(report).toContain("3/20 trials completed. Prior usage and spend unknown");
			expect(report).toMatch(/bug-fix-coverage \| failed \(CLI crashed\).*invalid file/);
			expect(report).toContain(`${tasks[1].id} | not completed | failed (CLI timeout)`);
			expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining(message), "error");
		},
	);

	it("surfaces cleanup failures even during cancellation", async () => {
		const { run, hooks, ui } = fixture();
		const started = Promise.withResolvers<void>();
		container.mockImplementationOnce(async (_, __, ___, signal) => {
			started.resolve();
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			throw new ContainerCleanupError("Failed to verify removal of container benchmark-123");
		});
		const pending = run();
		await started.promise;
		await run("cancel");
		await pending;
		expect(ui.notify).toHaveBeenCalledWith(
			expect.stringContaining(
				"Benchmark cancelled, but cleanup failed: Failed to verify removal of container benchmark-123",
			),
			"error",
		);
		expect(hooks.busy()).toBe(false);
	});

	it("stops on infrastructure failure without reporting a score or zero cost", async () => {
		const { run, hooks, ui } = fixture();
		container.mockRejectedValueOnce(new Error("network unavailable"));
		await run();
		expect(container).toHaveBeenCalledTimes(1);
		expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("0/20 trials completed"), "warning");
		expect(ui.notify).toHaveBeenLastCalledWith("network unavailable Installed CLI cost unknown.", "error");
		expect(hooks.busy()).toBe(false);
	});
});
