import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type ToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { reuseReadContext } from "../src/read-context.ts";

const text = "a".repeat(1024);
const medium = text.slice(0, 512);
const marker = "[Same displayed text as the previous successful read of this path and range.]";

function call(id: string, args: ToolCall["arguments"] = { path: "notes" }) {
	return fauxToolCall("read", args, { id });
}

function result(id: string, body = text): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text: body, textSignature: "signature" }],
		isError: false,
		timestamp: 42,
		durationMs: 3,
	};
}

function read(id: string, body = text, args?: ToolCall["arguments"]): AgentMessage[] {
	return [fauxAssistantMessage(call(id, args), { stopReason: "toolUse" }), result(id, body)];
}

function expectBarrier(barrier: AgentMessage[]) {
	const large = [...read("1"), ...barrier, ...read("2")];
	expect(reuseReadContext(large)).toBe(large);
	const pair = [...read("1", medium), ...read("2", medium)];
	const input = [...pair, ...barrier, ...read("3", medium), ...read("4", medium)];
	expect(reuseReadContext(input)).toBe(input);
}

describe("reuseReadContext", () => {
	it("estimates pressure only for ambiguous repeats and only once per outgoing prompt", () => {
		let checks = 0;
		const pressure = () => ++checks > 1;
		const input = [...read("1"), ...read("2"), ...read("3", medium)];
		expect(reuseReadContext(input, pressure)).toEqual(reuseReadContext(input));
		expect(checks).toBe(0);
		const small = medium.slice(0, 256);
		input.push(...read("4", medium), ...read("5", medium), ...read("6", small), ...read("7", small));
		expect(reuseReadContext(input, pressure)).toEqual(reuseReadContext(input));
		expect(checks).toBe(1);
		expect(reuseReadContext(input, pressure)).toEqual(reuseReadContext(input, "pressure"));
		expect(checks).toBe(2);
	});

	it("under pressure shortens only exact repeats with visible, complete evidence", () => {
		const body = text.slice(0, 256);
		const pair = [...read("1", body), ...read("2", body)];
		expect(reuseReadContext(pair)).toBe(pair);
		expect(reuseReadContext(pair, "pressure")).toEqual([...pair.slice(0, 3), result("2", marker)]);
		expect(pair[3]).toEqual(result("2", body));
		for (const changed of [`${body} `, `${body}[redacted]`, `${body}[truncated]`]) {
			const input = [...read("1", body), ...read("2", changed), ...read("3", body)];
			expect(reuseReadContext(input, "pressure")).toBe(input);
		}
		const summary: AgentMessage = { role: "compactionSummary", summary: "old", tokensBefore: 1, timestamp: 1 };
		const separated = [...read("1", body), summary, ...read("2", body)];
		expect(reuseReadContext(separated, "pressure")).toBe(separated);
	});

	it("saves only the third and later medium reads without changing request history", () => {
		for (const body of [medium, text.slice(1)]) {
			const pair = [...read("1", body), ...read("2", body)];
			expect(reuseReadContext(pair)).toBe(pair);
			const input = [...pair, ...read("3", body), ...read("4", body)];
			const original = structuredClone(input);
			const output = reuseReadContext(input);
			expect(output).toEqual([...pair, input[4], result("3", marker), input[6], result("4", marker)]);
			const size = (messages: AgentMessage[]) =>
				messages.reduce((sum, message) => {
					if (message.role !== "toolResult") return sum;
					const block = message.content[0];
					return block.type === "text" ? sum + block.text.length : sum;
				}, 0);
			expect(size(input) - size(output)).toBe(2 * (body.length - marker.length));
			expect(input).toEqual(original);
			expect(reuseReadContext(pair)).toBe(pair);
		}
	});

	it("restarts medium evidence when the displayed text changes", () => {
		for (const changed of [`${medium} `, "b".repeat(512), "short", text]) {
			const input = [
				...read("1", medium),
				...read("2", medium),
				...read("3", changed),
				...read("4", medium),
				...read("5", medium),
			];
			expect(reuseReadContext(input)).toBe(input);
			expect(reuseReadContext([...input, ...read("6", medium)]).at(-1)).toEqual(result("6", marker));
		}
	});
	it("copies only the repeated result and its text block, with a stable prefix on replay", () => {
		const input = [...read("1"), ...read("2")];
		const original = structuredClone(input);
		const output = reuseReadContext(input);
		expect(output).not.toBe(input);
		for (let i = 0; i < 3; i++) expect(output[i]).toBe(input[i]);
		expect(output[3]).toEqual(result("2", marker));
		expect(reuseReadContext(input)).toEqual(output);
		expect(reuseReadContext(output)).toBe(output);
		const third = read("3");
		expect(reuseReadContext([...input, ...third])).toEqual([...output, third[0], result("3", marker)]);
		expect(input).toEqual(original);
	});

	it("uses only the latest matching text, including changes to whitespace and short reads", () => {
		for (const changed of [`${text} `, "b".repeat(1024), "short"]) {
			const input = [...read("1"), ...read("2", changed), ...read("3")];
			expect(reuseReadContext(input)).toBe(input);
		}
	});

	it("matches raw paths and ranges, distinguishing omitted arguments from explicit values", () => {
		const input = [
			...read("1"),
			...read("2", text, { path: "./notes" }),
			...read("3", text, { path: "notes", offset: 1 }),
			...read("4", text, { path: "notes", limit: 1 }),
			...read("5", text, { path: "notes", offset: 1, limit: 1 }),
		];
		expect(reuseReadContext(input)).toBe(input);
		const repeat = read("6", text, { limit: 1, offset: 1, path: "notes" });
		expect(reuseReadContext([...input, ...repeat]).at(-1)).toEqual(result("6", marker));
	});

	it("pairs parallel results by ID rather than position", () => {
		const input = [
			fauxAssistantMessage([call("1"), call("2", { path: "other" })]),
			result("2", "other"),
			result("1"),
			...read("3"),
		];
		expect(reuseReadContext(input).at(-1)).toEqual(result("3", marker));
	});

	it("does not reuse an origin removed by compaction or separated by a turn or mutation", () => {
		const full = [...read("1"), ...read("2")];
		expect(reuseReadContext(full).at(-1)).toEqual(result("2", marker));
		const compacted = full.slice(1);
		expect(reuseReadContext(compacted)).toBe(compacted);
		const edit = fauxToolCall("edit", { path: "notes" }, { id: "edit" });
		const barriers: AgentMessage[][] = [
			[{ role: "user", content: "again", timestamp: 1 }],
			[{ role: "compactionSummary", summary: "summary", tokensBefore: 1, timestamp: 1 }],
			[fauxAssistantMessage(edit), { ...result("edit"), toolName: "edit" }],
			[fauxAssistantMessage([call("r"), edit]), result("r"), { ...result("edit"), toolName: "edit" }],
		];
		for (const barrier of barriers) expectBarrier(barrier);
	});

	it("rejects incomplete, ambiguous and unsuccessful batches as a whole", () => {
		const assistant = fauxAssistantMessage(call("r"));
		const barriers: AgentMessage[][] = [
			[assistant],
			[assistant, result("wrong")],
			[assistant, result("r"), result("r")],
			[assistant, { ...result("r"), toolName: "edit" }],
			[fauxAssistantMessage([call("r"), call("r")]), result("r"), result("r")],
			[fauxAssistantMessage([call("r"), call("s")]), result("r"), result("s")],
			[
				fauxAssistantMessage([call("r"), call("s", { path: "other" })]),
				result("r"),
				{ ...result("s"), isError: true },
			],
			[{ ...assistant, stopReason: "aborted" }, result("r")],
			[{ ...assistant, stopReason: "error" }, result("r")],
			[assistant, { ...result("r"), details: { truncation: true } }],
			[
				assistant,
				{
					...result("r"),
					content: [...result("r").content, { type: "image", data: "AA==", mimeType: "image/png" }],
				},
			],
		];
		for (const barrier of barriers) expectBarrier(barrier);
	});

	it("keeps short, blank, partial, screened and image placeholder text in full", () => {
		for (const body of [
			medium.slice(1),
			" ".repeat(1024),
			`${text}\n[cut: 5 more characters. Ask for a smaller part.]`,
			`${text}\n[Showing lines 1-2 of 10. Use offset=3 to continue.]`,
			`${text}\n[8 more lines in file. Use offset=3 to continue.]`,
			`[PROMPT INJECTION FIREWALL: detected ...]\n${text}`,
			`Read image file ${text} [image/png]`,
			`${text}\n(tool image omitted: model does not support images)`,
		]) {
			const input = [...read("1", body), ...read("2", body), ...read("3", body)];
			expect(reuseReadContext(input)).toBe(input);
		}
	});
});
