// Pi tools for a fixed set of in-memory benchmark files.
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { Check } from "typebox/value";

const limit = 4096;
const path = Type.String({ minLength: 1, maxLength: 80 });
const text = Type.String({ maxLength: limit });

/** Only listed fixture paths exist. No tool resolves a path on the host. */
export function workspaceTools(
	files: Map<string, string>,
	test: (signal?: AbortSignal) => Promise<string>,
): ToolDefinition[] {
	function read(name: string) {
		const content = files.get(name);
		if (content === undefined) throw new Error("Unknown file. Use list for exact names.");
		return content;
	}

	function write(name: string, content: string) {
		if (content.length > limit) throw new Error(`File exceeds ${limit} characters`);
		files.set(name, content);
		return `Updated ${name}`;
	}

	return [
		tool("list", "List all workspace files", Type.Object({}), () => Array.from(files.keys()).join("\n")),
		tool("read", "Read one workspace file", Type.Object({ path }), (args) => read(args.path)),
		tool(
			"write",
			`Replace an existing file (max ${limit} characters)`,
			Type.Object({ path, content: text }),
			(args) => {
				read(args.path);
				return write(args.path, args.content);
			},
		),
		tool(
			"edit",
			"Replace one unique literal match",
			Type.Object({ path, oldText: Type.String({ minLength: 1, maxLength: limit }), newText: text }),
			(args) => {
				const content = read(args.path);
				const start = content.indexOf(args.oldText);
				if (start < 0 || start !== content.lastIndexOf(args.oldText)) throw new Error("Expected one exact match");
				return write(
					args.path,
					content.replace(args.oldText, () => args.newText),
				);
			},
		),
		tool("test", "Run visible examples only", Type.Object({}), (_, signal) => test(signal)),
	];
}

function tool<T extends TSchema>(
	name: string,
	description: string,
	parameters: T,
	run: (args: Static<T>, signal?: AbortSignal) => string | Promise<string>,
): ToolDefinition {
	return {
		name,
		label: name,
		description,
		parameters,
		executionMode: "sequential",
		async execute(_id, args, signal) {
			signal?.throwIfAborted();
			if (!Check(parameters, args)) throw new Error("Invalid workspace arguments");
			const text = await run(args, signal);
			return { content: [{ type: "text", text }], details: {} };
		},
	};
}
