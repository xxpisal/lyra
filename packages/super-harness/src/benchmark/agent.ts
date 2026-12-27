// Isolated benchmark conversations share only the virtual files and trial budget.
import type { Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { evaluatePermissionGate, evaluateQualityGate, fitToolResult, screenToolResult } from "../guardrails.ts";
import { extractHandoffNote, HANDOFF_NOTE_INSTRUCTION } from "../handoff.ts";
import { BUILTIN_SUB_HARNESSES, CODING_SUB_HARNESS } from "../presets.ts";
import { resolveToolLoadout } from "../schema.ts";
import { redactSecrets } from "../secrets.ts";
import type { SubHarnessSpec } from "../types.ts";
import type { BenchmarkOptions, TrialControl } from "./runner.ts";
import type { Arm } from "./types.ts";

// Only these virtual equivalents can satisfy a built-in Pi tool loadout.
const capabilities = new Map([
	["list", "ls"],
	["read", "read"],
	["write", "write"],
	["edit", "edit"],
	["test", "bash"],
]);

const invoke = {
	name: "invoke_harness",
	description: `Delegate one task in the same virtual workspace. Available specialists: ${BUILTIN_SUB_HARNESSES.map(
		(spec) => spec.id,
	).join(", ")}.`,
	parameters: Type.Object({ harnessId: Type.String(), task: Type.String({ minLength: 1 }) }),
};

/** Run one benchmark arm without loading a Pi session, extensions, or host resources. */
export async function runAgent(
	prompt: string,
	arm: Arm,
	tools: ToolDefinition[],
	options: BenchmarkOptions,
	control: TrialControl,
): Promise<void> {
	const workspace = tools.filter((tool) => capabilities.has(tool.name));
	const base = piPrompt(workspace, options.model);
	await run(prompt, arm === "lyra" ? options.routerPrompt(base) : base, workspace);

	async function run(task: string, systemPrompt: string, available: ToolDefinition[], specialist?: SubHarnessSpec) {
		const router = arm === "lyra" && !specialist;
		const policy = router ? CODING_SUB_HARNESS : specialist;
		const declarations = available.map(({ name, description, parameters }) => ({ name, description, parameters }));
		if (router) declarations.push(invoke);
		const messages: Message[] = [{ role: "user", content: task, timestamp: Date.now() }];
		for (let turn = 0; turn < (specialist?.maxTurns ?? Infinity); turn++) {
			control.beforeRequest();
			const response = await options.modelRegistry
				.streamSimple(
					options.model,
					{ systemPrompt, messages: [...messages], tools: declarations },
					{
						signal: control.signal,
						maxRetries: 0,
						reasoning: options.thinking === "off" ? undefined : options.thinking,
					},
				)
				.result();
			control.usage(response.usage);
			control.signal.throwIfAborted();
			if (response.stopReason !== "stop" && response.stopReason !== "toolUse") {
				throw new Error(response.errorMessage ?? `Incomplete response: ${response.stopReason}`);
			}
			const calls = response.content.filter((part) => part.type === "toolCall");
			if (!calls.length) {
				if (response.stopReason === "toolUse") throw new Error("Missing tool call");
				return response.content.map((part) => (part.type === "text" ? part.text : "")).join("");
			}
			messages.push(response);
			for (const call of calls) {
				control.signal.throwIfAborted();
				const result =
					router && call.name === invoke.name
						? await delegate(call)
						: await executeWorkspace(call, available, control.signal, policy);
				messages.push({
					role: "toolResult",
					toolName: call.name,
					toolCallId: call.id,
					...result,
					timestamp: Date.now(),
				});
			}
		}
		throw new Error("Specialist turn limit reached");
	}

	async function delegate(call: ToolCall): Promise<Result> {
		const args = call.arguments;
		if (call.argumentsError || !Check(invoke.parameters, args)) return failure("Expected harnessId and task");
		const spec = BUILTIN_SUB_HARNESSES.find((entry) => entry.id === args.harnessId);
		if (!spec) return failure("Unknown built-in specialist");
		const allowed = resolveToolLoadout(spec.tools);
		const available = workspace.filter((tool) => allowed.includes(capabilities.get(tool.name) ?? ""));
		control.delegate();
		// Child request failures and trial limits must escape, not become recoverable tool errors.
		const output = await run(args.task, spec.systemPrompt + HANDOFF_NOTE_INSTRUCTION, available, spec);
		return { isError: false, content: [{ type: "text", text: redactSecrets(extractHandoffNote(output)).text }] };
	}
}

// Pi's internal prompt builder includes host documentation paths. Mirror its portable sections only.
function piPrompt(tools: ToolDefinition[], { name, id, provider }: BenchmarkOptions["model"]): string {
	const details = name === id ? `provider: ${provider}` : `id: ${id}, provider: ${provider}`;
	const list = tools.map((tool) => `- ${tool.name}: ${tool.description}`).join("\n");
	return [
		"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
		`<tools>\n${list}\n\nAdditional tools may be available.\n</tools>`,
		"<rules>\n- Be concise in your responses\n- Show file paths clearly when working with files\n</rules>",
		`<model>\nYou are powered by the model ${name} (${details}).\n</model>`,
		"<cwd>\n/workspace\n</cwd>",
	].join("\n\n");
}

type Result = Pick<ToolResultMessage, "content" | "isError">;

function failure(text: string): Result {
	return { isError: true, content: [{ type: "text", text }] };
}

async function executeWorkspace(
	call: ToolCall,
	tools: ToolDefinition[],
	signal: AbortSignal,
	policy?: SubHarnessSpec,
): Promise<Result> {
	const tool = tools.find((entry) => entry.name === call.name);
	if (!tool) return failure(`Tool ${call.name} is unavailable`);
	if (call.argumentsError) return failure(call.argumentsError);
	const args = call.arguments;
	if (policy) {
		// No cwd: the fixture map enforces paths without resolving anything on the host.
		const blocked =
			evaluateQualityGate(policy.qualityGate, tool.name, args) ??
			(policy.permissionGate && evaluatePermissionGate(policy.permissionGate, tool.name, args));
		if (blocked) return failure(blocked);
	}
	try {
		// Workspace tools validate their own arguments and require no extension context.
		const { content } = await tool.execute(call.id, args, signal, undefined, undefined as never);
		if (!policy) return { isError: false, content };
		return {
			isError: false,
			content: content.map((part) => {
				if (part.type !== "text") return part;
				const screened = screenToolResult(redactSecrets(part.text).text, policy.inputFirewall);
				return { ...part, text: fitToolResult(screened.text, policy.contextPolicy?.maxToolResultChars) };
			}),
		};
	} catch (error) {
		signal.throwIfAborted();
		return failure(error instanceof Error ? error.message : String(error));
	}
}
