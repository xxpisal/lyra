// Exercise installed command gating and real fixture grading without Docker or provider access.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerBenchmark } from "../src/benchmark/command.ts";
import { runContainer } from "../src/benchmark/container.ts";
import { loadHistory, saveRun } from "../src/benchmark/history.ts";
import { tasks } from "../src/benchmark/tasks.ts";

vi.mock("../src/benchmark/container.ts", () => ({ runContainer: vi.fn() }));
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
		container.mockReset().mockImplementation(async (_, __, task) => task.files);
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
			expect.stringContaining("EXTERNAL billing limits"),
			expect.anything(),
		);
		expect(container).not.toHaveBeenCalled();
		expect(hooks.busy()).toBe(false);
	});

	it("alternates ten pairs with only the selected settings and grades fresh workspaces outside replay history", async () => {
		const { run, hooks, ui } = fixture();
		container.mockResolvedValueOnce({ "coverage.js": "function covered() { return -1; }" });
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

	it("shares the replay lock and cancellation signal", async () => {
		const { run, hooks, ui } = fixture();
		const started = Promise.withResolvers<AbortSignal>();
		container.mockImplementationOnce(async (_, __, task, signal) => {
			started.resolve(signal);
			await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
			return task.files;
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

	it("stops on infrastructure failure without reporting a score or zero cost", async () => {
		const { run, hooks, ui } = fixture();
		container.mockRejectedValueOnce(new Error("network unavailable"));
		await run();
		expect(container).toHaveBeenCalledTimes(1);
		expect(ui.notify.mock.calls).toEqual([["network unavailable Installed CLI cost unknown.", "error"]]);
		expect(hooks.busy()).toBe(false);
	});
});
