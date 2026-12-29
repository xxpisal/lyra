import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TextContent, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";

const SAME_READ = "[Same displayed text as the previous successful read of this path and range.]";

/** Shorten repeated reads only in the outgoing prompt, using full results still visible in this invocation. */
export function reuseReadContext(
	messages: AgentMessage[],
	mode: "normal" | "pressure" | (() => boolean) = "normal",
): AgentMessage[] {
	const previous = new Map<string, { text: string; count: number }>();
	let output: AgentMessage[] | undefined;
	for (let start = 0; start < messages.length; ) {
		let end = start + 1;
		while (messages[end]?.role === "toolResult") end++;
		const batch = readBatch(messages, start, end);
		start = end;
		if (!batch) {
			previous.clear();
			continue;
		}
		for (const [key, { index, result, block }] of batch) {
			const { text } = block;
			if (text.length < (mode === "normal" ? 512 : 256)) {
				previous.delete(key);
				continue;
			}
			const last = previous.get(key);
			const count = last?.text === text ? last.count + 1 : 1;
			previous.set(key, { text, count });
			if (count < 2) continue;
			// Only a repeat normal mode would keep can justify estimating the entire prompt.
			if (text.length < 1024 && (text.length < 512 || count < 3)) {
				if (mode !== "normal" && mode !== "pressure") mode = mode() ? "pressure" : "normal";
				if (mode === "normal") continue;
			}
			output ??= messages.slice();
			output[index] = { ...result, content: [{ ...block, text: SAME_READ }] };
		}
	}
	return output ?? messages;
}

type Read = { index: number; result: ToolResultMessage; block: TextContent };

// Validate the entire batch before using any result. Parallel reads of the same range have no reliable order.
function readBatch(messages: AgentMessage[], start: number, end: number): Map<string, Read> | undefined {
	const assistant = messages[start];
	if (
		assistant.role !== "assistant" ||
		assistant.errorMessage !== undefined ||
		(assistant.stopReason !== "toolUse" && assistant.stopReason !== "stop")
	) {
		return;
	}
	const pending = new Map<string, string>();
	for (const call of assistant.content) {
		if (call.type !== "toolCall") continue;
		const key = readKey(call);
		if (!key || !call.id.trim() || pending.has(call.id)) return;
		pending.set(call.id, key);
	}
	if (!pending.size || pending.size !== end - start - 1) return;

	const batch = new Map<string, Read>();
	for (let index = start + 1; index < end; index++) {
		const result = messages[index];
		if (
			result.role !== "toolResult" ||
			result.toolName !== "read" ||
			result.isError ||
			result.details !== undefined ||
			result.nestedCalls !== undefined ||
			result.content.length !== 1
		) {
			return;
		}
		const key = pending.get(result.toolCallId);
		const block = result.content[0];
		if (!key || batch.has(key) || block.type !== "text" || !block.text.trim() || partialText.test(block.text)) return;
		pending.delete(result.toolCallId);
		batch.set(key, { index, result, block });
	}
	return batch;
}

// Read and guardrail notices can survive in the text even when result details are absent.
const partialText =
	/\[cut:|\[redacted|\[truncated|\[same displayed text|prompt injection firewall|\[output blocked by input firewall|\[showing lines |\[line \d+ is .*exceeds |\[\d+ more lines in file|read image file |image omitted:|unsupported image/i;

function readKey(call: ToolCall): string | undefined {
	if (call.name !== "read" || call.namespace !== undefined || call.argumentsError !== undefined) return;
	const { path, offset, limit } = call.arguments;
	if (typeof path !== "string" || !path.trim()) return;
	for (const name of Object.keys(call.arguments)) {
		if (name === "path") continue;
		if (name !== "offset" && name !== "limit") return;
		const value = call.arguments[name];
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return;
	}
	// Numeric fields first so arbitrary path characters cannot collide with the range separators.
	return `${offset}:${limit}:${path}`;
}
