import type { StatechartCheckResult, StatechartSpec } from "./types.ts";

/**
 * Deterministically validate a statechart model for undefined states, unreachable states,
 * dead-end non-terminal states, and duplicate transitions.
 */
export function validateStatechart(spec: StatechartSpec): StatechartCheckResult {
	const errors: string[] = [];
	const stateSet = new Set(spec.states);
	const terminalSet = new Set(spec.terminalStates ?? []);

	if (spec.states.length === 0) {
		errors.push("Statechart must define at least one state.");
	}
	if (!stateSet.has(spec.initial)) {
		errors.push(`Initial state "${spec.initial}" is not listed in states.`);
	}
	for (const terminal of terminalSet) {
		if (!stateSet.has(terminal)) {
			errors.push(`Terminal state "${terminal}" is not listed in states.`);
		}
	}

	const outgoing = new Map<string, string[]>();
	const seenEdges = new Set<string>();
	for (const t of spec.transitions) {
		if (!stateSet.has(t.from)) {
			errors.push(`Transition "${t.from} --(${t.event})--> ${t.to}" references undefined source state "${t.from}".`);
		}
		if (!stateSet.has(t.to)) {
			errors.push(`Transition "${t.from} --(${t.event})--> ${t.to}" references undefined target state "${t.to}".`);
		}
		const edgeKey = `${t.from}\0${t.event}\0${t.guard ?? ""}\0${t.to}`;
		if (seenEdges.has(edgeKey)) {
			errors.push(`Duplicate transition "${t.from} --(${t.event})--> ${t.to}".`);
		}
		seenEdges.add(edgeKey);

		const list = outgoing.get(t.from);
		if (list) {
			list.push(t.to);
		} else {
			outgoing.set(t.from, [t.to]);
		}
	}

	// BFS reachability from initial state
	const reachable = new Set<string>();
	if (stateSet.has(spec.initial)) {
		const queue: string[] = [spec.initial];
		reachable.add(spec.initial);
		for (let i = 0; i < queue.length; i++) {
			const current = queue[i];
			for (const next of outgoing.get(current) ?? []) {
				if (stateSet.has(next) && !reachable.has(next)) {
					reachable.add(next);
					queue.push(next);
				}
			}
		}
	}

	const unreachableStates = spec.states.filter((s) => !reachable.has(s));
	for (const state of unreachableStates) {
		errors.push(`Unreachable state "${state}" cannot be reached from initial state "${spec.initial}".`);
	}

	const deadEndStates = spec.states.filter((s) => !terminalSet.has(s) && (outgoing.get(s)?.length ?? 0) === 0);
	for (const state of deadEndStates) {
		errors.push(`Dead-end state "${state}" is not marked terminal and has no outgoing transitions.`);
	}

	return {
		valid: errors.length === 0,
		errors,
		unreachableStates,
		deadEndStates,
	};
}

function sanitizeStateId(name: string): string {
	return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

/** Render a StatechartSpec as a Mermaid `stateDiagram-v2` diagram. */
export function renderStatechartMermaid(spec: StatechartSpec): string {
	const lines: string[] = ["stateDiagram-v2"];
	const idOf = new Map<string, string>();
	for (const state of spec.states) {
		const safe = sanitizeStateId(state);
		idOf.set(state, safe);
		if (safe !== state) {
			lines.push(`    state "${state.replace(/"/g, "'")}" as ${safe}`);
		}
	}

	lines.push(`    [*] --> ${idOf.get(spec.initial) ?? sanitizeStateId(spec.initial)}`);

	for (const t of spec.transitions) {
		const fromId = idOf.get(t.from) ?? sanitizeStateId(t.from);
		const toId = idOf.get(t.to) ?? sanitizeStateId(t.to);
		const label = t.guard ? `${t.event} [${t.guard}]` : t.event;
		lines.push(`    ${fromId} --> ${toId}: ${label}`);
	}

	for (const terminal of spec.terminalStates ?? []) {
		const termId = idOf.get(terminal) ?? sanitizeStateId(terminal);
		lines.push(`    ${termId} --> [*]`);
	}

	return lines.join("\n");
}

/** Format validation results, invariants, and Mermaid diagram into a concise report. */
export function formatStatechartReport(spec: StatechartSpec, check: StatechartCheckResult): string {
	const status = check.valid ? "VALID" : `INVALID (${check.errors.length} issue(s))`;
	const lines: string[] = [`## Statechart: ${spec.name} [${status}]`];

	if (check.errors.length > 0) {
		lines.push("", "### Violations");
		for (const err of check.errors) {
			lines.push(`- ${err}`);
		}
	}

	if (spec.invariants && spec.invariants.length > 0) {
		lines.push("", "### Invariants");
		for (const inv of spec.invariants) {
			lines.push(`- ${inv}`);
		}
	}

	lines.push("", "```mermaid", renderStatechartMermaid(spec), "```");
	return lines.join("\n");
}
