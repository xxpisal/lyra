import { CodemodeSandbox } from "@earendil-works/pi-codemode";

/** Run one submitted function in a fresh worker, returning only numeric results or null per input. */
export async function runSolution(
	name: string,
	parameter: string,
	body: string,
	inputs: number[][][],
	signal?: AbortSignal,
): Promise<unknown[]> {
	signal?.throwIfAborted();
	const sandbox = new CodemodeSandbox({ tools: [], timeoutMs: 1500, memoryLimitBytes: 16 * 1024 * 1024 });
	try {
		// Replay the same cases in a different order to detect answers keyed to the call count.
		const replay = inputs.slice(1).concat(inputs.slice(0, 1));
		// Compile only inside QuickJS, outside the driver's lexical scope. Never serialize guest objects.
		const code = `
			const inputs = ${JSON.stringify([...inputs, ...replay])};
			for (const input of inputs) {
				input.forEach(Object.freeze);
				Object.freeze(input);
			}
			const results = Object.setPrototypeOf([], null);
			const solve = globalThis[${JSON.stringify(name)}] = new Function(${JSON.stringify(parameter)}, ${JSON.stringify(`"use strict";\n${body}`)});
			for (let i = 0; i < inputs.length; i++) {
				try {
					const value = solve(inputs[i]);
					results[i] = typeof value === "number" ? value : null;
				} catch { results[i] = null; }
			}
			return results;`;
		const result = await sandbox.execute(code, { signal });
		signal?.throwIfAborted();
		if (result.ok) {
			const values: unknown = result.value;
			if (!Array.isArray(values) || values.length !== inputs.length * 2) return [];
			for (let i = 0; i < inputs.length; i++) {
				if (values[inputs.length + i] !== values[(i + 1) % inputs.length]) return [];
			}
			return values.slice(0, inputs.length);
		}
		if (result.error.kind === "sandbox") throw new Error("Coding sandbox unavailable");
		if (result.error.kind === "aborted") throw new DOMException("Coding evaluation aborted", "AbortError");
		return [];
	} finally {
		await sandbox.close();
	}
}
