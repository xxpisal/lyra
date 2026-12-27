// Exercise the registered command with real benchmark storage and an offline-only model registry.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBenchmark } from "../src/benchmark/command.ts";
import { loadHistory } from "../src/benchmark/history.ts";
import type { BenchmarkOptions } from "../src/benchmark/runner.ts";
import { tasks } from "../src/benchmark/tasks.ts";

function reply() {
	const message = fauxAssistantMessage("done");
	message.usage.totalTokens = 10;
	message.usage.cost.total = 0.125;
	return message;
}

function fixture(cwd: string) {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const pi = { registerCommand, on: vi.fn(), getThinkingLevel: () => "medium" };
	let busy = false;
	const hooks = {
		busy: () => busy,
		setBusy: vi.fn((value: boolean) => {
			busy = value;
		}),
		remaining: () => 100,
		charge: vi.fn(),
		routerPrompt: vi.fn((base: string) => `Route this fixture.\n${base}`),
	};
	registerBenchmark(pi as unknown as ExtensionAPI, hooks);
	const [name, command] = registerCommand.mock.calls[0];
	expect(name).toBe("benchmark");
	const streamSimple = vi.fn<BenchmarkOptions["modelRegistry"]["streamSimple"]>(() => {
		const stream = createAssistantMessageEventStream();
		stream.end(reply());
		return stream;
	});
	const ui = { confirm: vi.fn(async () => true), notify: vi.fn() };
	const model = fauxProvider().getModel();
	const ctx = { cwd, ui, hasUI: true, model, modelRegistry: { streamSimple } };
	const run = (args: string) => command.handler(args, ctx as unknown as ExtensionCommandContext);
	return { run, ctx, ui, hooks, streamSimple };
}

describe("registerBenchmark", () => {
	let cwd: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "pi-benchmark-command-"));
	});
	afterEach(() => rmSync(cwd, { recursive: true, force: true }));

	it("releases the lock without starting or saving a declined comparison", async () => {
		const { run, ui, hooks, streamSimple } = fixture(cwd);
		ui.confirm.mockResolvedValue(false);
		await run("compare");
		expect(ui.confirm).toHaveBeenCalledWith(
			"Run paid benchmark comparison?",
			expect.stringContaining("$100.000000 remaining"),
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(hooks.setBusy.mock.calls).toEqual([[true], [false]]);
		expect(streamSimple).not.toHaveBeenCalled();
		expect(hooks.charge).not.toHaveBeenCalled();
		expect(loadHistory(cwd)).toEqual([]);
	});

	it("refuses headless comparison even with an approving UI stub", async () => {
		const { run, ctx, ui, hooks, streamSimple } = fixture(cwd);
		ctx.hasUI = false;
		await run("compare");
		expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("interactive confirmation"), "warning");
		expect(ui.confirm).not.toHaveBeenCalled();
		expect(hooks.setBusy).not.toHaveBeenCalled();
		expect(streamSimple).not.toHaveBeenCalled();
	});

	it("does not prompt or release the shared lock held by an evaluation", async () => {
		const { run, ui, hooks, streamSimple } = fixture(cwd);
		hooks.setBusy(true);
		await run("compare");
		expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("already in progress"), "warning");
		expect(ui.confirm).not.toHaveBeenCalled();
		expect(hooks.busy()).toBe(true);
		expect(streamSimple).not.toHaveBeenCalled();
	});

	it("cancels an active request, charges final usage and discards the incomplete run", async () => {
		const { run, hooks, ui, streamSimple } = fixture(cwd);
		const started = Promise.withResolvers<void>();
		const pending = createAssistantMessageEventStream();
		streamSimple.mockImplementationOnce(() => {
			started.resolve();
			return pending;
		});
		const comparison = run("compare");
		await started.promise;
		expect(hooks.busy()).toBe(true);
		await run("cancel");
		expect(streamSimple.mock.calls[0][2]?.signal?.aborted).toBe(true);
		const aborted = reply();
		aborted.stopReason = "aborted";
		pending.end(aborted);
		await comparison;
		expect(streamSimple).toHaveBeenCalledTimes(1);
		expect(hooks.charge).toHaveBeenCalledTimes(1);
		expect(hooks.charge.mock.calls[0][0]).toBe(aborted.usage);
		expect(ui.notify).toHaveBeenCalledWith("Benchmark cancelled. Reported cost: $0.125000.", "warning");
		expect(hooks.busy()).toBe(false);
		expect(loadHistory(cwd)).toEqual([]);
	});

	it("persists a confirmed comparison and reads its report without another prompt or request", async () => {
		const { run, ctx, ui, hooks, streamSimple } = fixture(cwd);
		await run("compare");
		const history = loadHistory(cwd);
		expect(history).toMatchObject([{ model: `${ctx.model.provider}/${ctx.model.id}`, thinking: "medium" }]);
		const arms = tasks.length * 2;
		expect(history[0].trials).toHaveLength(arms);
		expect(hooks.charge.mock.calls).toEqual(Array.from({ length: arms }, () => [reply().usage]));
		const base = streamSimple.mock.calls[0][1].systemPrompt;
		expect(hooks.routerPrompt).toHaveBeenCalledWith(base);
		expect(streamSimple.mock.calls[1][1].systemPrompt).toBe(`Route this fixture.\n${base}`);
		expect(hooks.busy()).toBe(false);
		expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("Lyra minus Pi:"), "info");
		await run("report");
		await run("history");
		expect(ui.notify.mock.calls).toEqual(Array(3).fill(ui.notify.mock.calls[0]));
		expect(ui.confirm).toHaveBeenCalledTimes(1);
		expect(streamSimple).toHaveBeenCalledTimes(arms);
	});
});
