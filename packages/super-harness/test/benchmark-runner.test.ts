// Exercise paired trials and real virtual workspaces with scripted, offline model replies.
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { BENCHMARK_LIMITS, type BenchmarkOptions, runBenchmark } from "../src/benchmark/runner.ts";
import { tasks } from "../src/benchmark/tasks.ts";

function reply(content: string | ToolCall | ToolCall[] = "done", tokens = 10): AssistantMessage {
	const message = fauxAssistantMessage(content, { stopReason: typeof content === "string" ? "stop" : "toolUse" });
	message.usage = {
		...message.usage,
		input: tokens,
		totalTokens: tokens,
		cost: { ...message.usage.cost, input: 0.125, total: 0.125 },
	};
	return message;
}

function offline(responses: AssistantMessage[]) {
	const controller = new AbortController();
	const onUsage = vi.fn<BenchmarkOptions["onUsage"]>();
	const streamSimple = vi.fn<BenchmarkOptions["modelRegistry"]["streamSimple"]>(() => {
		const stream = createAssistantMessageEventStream();
		stream.end(responses.shift() ?? reply());
		return stream;
	});
	const options: BenchmarkOptions = {
		model: fauxProvider().getModel(),
		// No real registry or provider fallback: the benchmark only needs streamSimple.
		modelRegistry: { streamSimple },
		thinking: "medium",
		routerPrompt: (base) => `Route this fixture.\n${base}`,
		signal: controller.signal,
		onUsage,
		withinBudget: () => true,
	};
	return { controller, options, onUsage, streamSimple };
}

const delegate = fauxToolCall("invoke_harness", { harnessId: "research", task: "Inspect coverage" });
const path = "coverage.js";

describe("offline benchmark runner", () => {
	it("alternates complete pairs and charges each response once, including specialist usage", async () => {
		const responses = [reply(), reply(delegate), reply("report", 37), reply()];
		const { options, onUsage, streamSimple } = offline([...responses]);
		const { trials } = await runBenchmark(options);
		expect(onUsage).toHaveBeenCalledTimes(tasks.length * 2 + 2);
		for (const [index, response] of responses.entries()) {
			expect(onUsage.mock.calls[index][0]).toBe(response.usage);
		}
		expect(trials.map(({ task, arm }) => [task, arm])).toEqual(
			tasks.flatMap(({ id }, index) => (index % 2 ? ["lyra", "pi"] : ["pi", "lyra"]).map((arm) => [id, arm])),
		);
		expect(streamSimple).toHaveBeenCalledTimes(tasks.length * 2 + 2);
		for (const [index, trial] of trials.entries()) {
			expect(trial.status).toBe("failed");
			expect(trial).toMatchObject(
				index === 1
					? { requests: 3, delegations: 1, tokens: 57, cost: 0.375 }
					: { requests: 1, delegations: 0, tokens: 10, cost: 0.125 },
			);
		}
		for (const [model, , settings] of streamSimple.mock.calls) {
			expect(model).toBe(options.model);
			expect(settings).toMatchObject({ reasoning: "medium", maxRetries: 0 });
		}
	});

	it("isolates arms and conversations, sharing only virtual files and the specialist handoff", async () => {
		const read = fauxToolCall("read", { path });
		const write = fauxToolCall("write", { path, content: "router edit" });
		const { options, streamSimple } = offline([
			reply([delegate, fauxToolCall("write", { path, content: "pi edit" })]),
			reply(),
			reply([read, write, delegate]),
			reply([write, delegate, read]),
			reply("private history<handoff_note>checked</handoff_note>"),
			reply(),
		]);
		const { trials } = await runBenchmark(options);
		expect(trials.slice(0, 2).map((trial) => trial.delegations)).toEqual([0, 1]);
		const contexts = streamSimple.mock.calls.map(([, context]) => context);
		expect(contexts).toHaveLength(tasks.length * 2 + 4);
		const [pi, piEnd, router, child, childEnd, routerEnd] = contexts;
		const tools = ["list", "read", "write", "edit", "test"];
		expect(pi.tools?.map((tool) => tool.name)).toEqual(tools);
		expect(pi.systemPrompt).toContain("<cwd>\n/workspace\n</cwd>");
		expect(piEnd.messages[2]).toMatchObject({ toolCallId: delegate.id, isError: true });
		expect(piEnd.messages[3]).toMatchObject({ isError: false });
		expect(router.tools?.map((tool) => tool.name)).toEqual([...tools, "invoke_harness"]);
		expect(router.systemPrompt).toBe(`Route this fixture.\n${pi.systemPrompt}`);
		expect(router.messages).toMatchObject([{ role: "user", content: tasks[0].prompt }]);
		expect(child.tools?.map((tool) => tool.name)).toEqual(["list", "read"]);
		expect(child.messages).toMatchObject([{ role: "user", content: "Inspect coverage" }]);
		expect(childEnd.messages.slice(2)).toMatchObject([
			{ toolCallId: write.id, isError: true },
			{ toolCallId: delegate.id, isError: true },
			{ toolCallId: read.id, isError: false, content: [{ text: "router edit" }] },
		]);
		expect(routerEnd.messages.slice(2)).toMatchObject([
			{ toolCallId: read.id, content: [{ text: tasks[0].files[path] }] },
			{ toolCallId: write.id, isError: false },
			{ toolCallId: delegate.id, isError: false, content: [{ text: "checked" }] },
		]);
	});

	it("allows the last request to finish but blocks another request across delegation", async () => {
		const calls = Array.from({ length: BENCHMARK_LIMITS.requests - 1 }, () => reply(fauxToolCall("list", {})));
		const { options } = offline([...calls, reply(), reply(delegate), ...calls]);
		const { trials } = await runBenchmark(options);
		expect(trials.slice(0, 2)).toMatchObject([
			{ status: "failed", requests: BENCHMARK_LIMITS.requests },
			{ status: "limit", requests: BENCHMARK_LIMITS.requests, delegations: 1 },
		]);
	});

	it("stops at the combined token cap without resuming the router", async () => {
		const child = reply("done", BENCHMARK_LIMITS.tokens - 10);
		const { options, onUsage } = offline([reply(), reply(delegate), child]);
		const { trials } = await runBenchmark(options);
		expect(onUsage.mock.calls[2][0]).toBe(child.usage);
		expect(trials[1]).toMatchObject({ status: "limit", tokens: BENCHMARK_LIMITS.tokens, cost: 0.25, requests: 2 });
	});

	it("charges usage and checks the session budget before issuing another request in the same trial", async () => {
		const first = reply(fauxToolCall("list", {}));
		const { options, onUsage, streamSimple } = offline([first]);
		let remaining = 0.1;
		onUsage.mockImplementation((usage) => {
			remaining -= usage.cost.total;
		});
		options.withinBudget = () => remaining > 0;
		await expect(runBenchmark(options)).rejects.toThrow("Session budget cap");
		expect(streamSimple).toHaveBeenCalledTimes(1);
		expect(onUsage).toHaveBeenCalledExactlyOnceWith(first.usage);
	});

	it("propagates cancellation to the active request and charges its final usage before rejecting", async () => {
		const { options, onUsage, controller, streamSimple } = offline([]);
		const pending = createAssistantMessageEventStream();
		streamSimple.mockReturnValueOnce(pending);
		const run = runBenchmark(options);
		const reason = new Error("cancelled");
		controller.abort(reason);
		expect(streamSimple.mock.calls[0][2]?.signal?.aborted).toBe(true);
		const aborted = reply("interrupted", 31);
		aborted.stopReason = "aborted";
		pending.end(aborted);
		await expect(run).rejects.toBe(reason);
		expect(onUsage).toHaveBeenCalledExactlyOnceWith(aborted.usage);
		expect(streamSimple).toHaveBeenCalledTimes(1);
	});
});
