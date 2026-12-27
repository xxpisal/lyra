import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { serializeConversation } from "../src/core/compaction/utils.ts";

function toolResult(toolName: string, text: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "tc1",
		toolName,
		content: text ? [{ type: "text", text }] : [],
		isError,
		timestamp: 0,
	};
}

describe("serializeConversation", () => {
	it("identifies short errors and errors without text", () => {
		const result = serializeConversation([toolResult("read", "Access denied", true), toolResult("bash", "", true)]);
		expect(result).toBe("[Tool error (read)]: Access denied\n\n[Tool error (bash)]");
	});

	it("labels empty command results neutrally and skips empty reads", () => {
		expect(serializeConversation([toolResult("powershell", ""), toolResult("read", "")])).toBe(
			"[Tool result (powershell)]",
		);
	});

	it.each([
		["bash", false, "Tests: 1 failed"],
		["powershell", false, "Tests: 42 passed"],
		["bash", true, "Command exited with code 1"],
		["read", true, "Permission denied"],
	] as const)("keeps the start and final diagnostic for %s (isError: %s)", (name, isError, diagnostic) => {
		const head = "Starting tests\n".padEnd(1000, "a");
		const tail = diagnostic.padStart(1000, "b");
		const message = toolResult(name, `${head}${"x".repeat(3000)}${tail}`, isError);
		const original = structuredClone(message);

		expect(serializeConversation([message])).toBe(
			`[Tool ${isError ? "error" : "result"} (${name})]: ${head}\n\n[... 3000 UTF-16 code units omitted ...]\n\n${tail}`,
		);
		expect(message).toEqual(original);
	});

	it("only omits content above the 2000-unit limit", () => {
		const head = "a".repeat(1000);
		const tail = "b".repeat(1000);
		expect(serializeConversation([toolResult("bash", head + tail)])).toBe(`[Tool result (bash)]: ${head}${tail}`);
		expect(serializeConversation([toolResult("bash", `${head}x${tail}`)])).toBe(
			`[Tool result (bash)]: ${head}\n\n[... 1 UTF-16 code unit omitted ...]\n\n${tail}`,
		);
	});

	it("counts whole surrogate pairs omitted at both cuts", () => {
		const head = "a".repeat(999);
		const tail = "b".repeat(999);
		const message = toolResult("powershell", `${head}\u{1D11E}x\u{1D11E}${tail}`);
		expect(serializeConversation([message])).toBe(
			`[Tool result (powershell)]: ${head}\n\n[... 5 UTF-16 code units omitted ...]\n\n${tail}`,
		);
	});

	it("should truncate long tool results", () => {
		const longContent = "x".repeat(5000);
		const result = serializeConversation([toolResult("read", longContent)]);

		expect(result).toContain("[Tool result]:");
		expect(result).toContain("[... 3000 more characters truncated]");
		expect(result).not.toContain("x".repeat(3000));
		// First 2000 chars should be present
		expect(result).toContain("x".repeat(2000));
	});

	it("should not truncate short tool results", () => {
		const shortContent = "x".repeat(1500);
		const result = serializeConversation([toolResult("read", shortContent)]);

		expect(result).toBe(`[Tool result]: ${shortContent}`);
		expect(result).not.toContain("truncated");
	});

	it("should not truncate assistant or user messages", () => {
		const longText = "y".repeat(5000);
		const messages: Message[] = [
			{
				role: "user",
				content: [{ type: "text", text: longText }],
				timestamp: Date.now(),
			},
			{
				role: "assistant",
				content: [{ type: "text", text: longText }],
				api: "anthropic",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).not.toContain("truncated");
		expect(result).toContain(longText);
	});

	it("should omit thinking", () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "private reasoning", thinkingSignature: "sig" },
					{ type: "text", text: "visible reply" },
					{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } },
				],
				api: "anthropic",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
		];

		const result = serializeConversation(messages);

		expect(result).toBe('[Assistant]: visible reply\n\n[Assistant tool calls]: read(path="a.ts")');
	});
});
