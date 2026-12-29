// Session-branch state and approval persistence for Lyra workflow runs.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const FLOW_ENTRY_TYPE = "super-harness:flow:v1";

export type Task = {
	id: string;
	title: string;
	criteria: string[];
	dependsOn: string[];
	areas: string[];
	mode: "afk" | "human";
	status: "todo" | "running" | "review" | "done" | "blocked";
	evidence: string[];
};

export type Flow = {
	mode: "direct" | "guided" | "autonomous";
	brief: string;
	prd: string;
	tasks: Task[];
	approved: boolean;
	archived: boolean;
};

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const MAX_RAW_TASKS_CHARS = 256_000;
const MAX_BRIEF_CHARS = 32_000;
const MAX_PRD_CHARS = 128_000;
const MAX_TASKS = 100;
const MAX_TITLE_CHARS = 240;
const MAX_CRITERIA = 32;
const MAX_CRITERION_CHARS = 500;
const MAX_DEPENDS_ON = 32;
const MAX_AREAS = 32;
const MAX_AREA_CHARS = 200;
export const MAX_EVIDENCE = 64;
const MAX_EVIDENCE_CHARS = 2_000;
const MAX_TOTAL_TEXT_CHARS = 512_000;

// Running snapshots survive crashes; this guard only lasts while the extension owns live work.
export const liveBatches = new WeakSet<ExtensionAPI>();

/** Bind a confirmation to this session and branch tip, even for identical task definitions. */
export function captureBranch(ctx: ExtensionContext): () => boolean {
	const session = ctx.sessionManager.getSessionId();
	const leaf = ctx.sessionManager.getLeafId();
	return () => ctx.sessionManager.getSessionId() === session && ctx.sessionManager.getLeafId() === leaf;
}

/**
 * Load the newest workflow state on the active session branch.
 * Fails closed to a fresh unapproved direct flow if the newest entry is invalid.
 * Never auto-resumes; consuming commands treat `approved` as plan approval only.
 */
export function load(ctx: ExtensionContext): Flow {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "custom" || entry.customType !== FLOW_ENTRY_TYPE) continue;
		return decodeFlow(entry.data) ?? createDefaultFlow();
	}
	return createDefaultFlow();
}

/** Block the confirmed running snapshot even when no space remains for recovery notes. */
export function blockOrphanedBatch(flow: Flow): Flow {
	const tasks = flow.tasks.map((task): Task => {
		if (task.status !== "running") return task;
		const evidence = [...task.evidence, "blocked: orphaned batch reconciled; outcome unknown"].slice(-MAX_EVIDENCE);
		return { ...task, status: "blocked", evidence };
	});
	// A full snapshot cannot be edited through normal board commands until running is cleared.
	if (validateFlowInvariants({ ...flow, tasks })) {
		for (const [index, task] of flow.tasks.entries()) {
			if (task.status === "running") tasks[index].evidence = task.evidence;
		}
	}
	return { ...flow, tasks };
}

/** Validate bounds and task graph invariants, then persist a snapshot on the active session branch. */
export function save(pi: ExtensionAPI, flow: Flow): void {
	const error = validateFlowInvariants(flow);
	if (error) throw new Error(error);
	pi.appendEntry(FLOW_ENTRY_TYPE, cloneFlow(flow));
}

/** Parse and validate a JSON draft task array, initializing every task to `todo` with empty evidence. */
export function parseTasks(raw: string): Task[] {
	if (raw.length > MAX_RAW_TASKS_CHARS) {
		throw new Error(`Task JSON exceeds maximum size of ${MAX_RAW_TASKS_CHARS} characters`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("Malformed task JSON");
	}
	if (!Array.isArray(parsed)) {
		throw new Error("Task JSON must be an array");
	}
	if (parsed.length > MAX_TASKS) {
		throw new Error(`Task count exceeds maximum of ${MAX_TASKS}`);
	}
	const tasks: Task[] = [];
	for (let i = 0; i < parsed.length; i++) {
		const decoded = decodeTask(parsed[i], "draft", i);
		if (!decoded.ok) throw new Error(decoded.error);
		tasks.push(decoded.task);
	}
	const graphError = validateTaskGraph(tasks, 0);
	if (graphError) throw new Error(graphError);
	return tasks;
}

function createDefaultFlow(): Flow {
	return {
		mode: "direct",
		brief: "",
		prd: "",
		tasks: [],
		approved: false,
		archived: false,
	};
}

function cloneFlow(flow: Flow): Flow {
	return {
		mode: flow.mode,
		brief: flow.brief,
		prd: flow.prd,
		tasks: flow.tasks.map((task) => ({
			id: task.id,
			title: task.title,
			criteria: [...task.criteria],
			dependsOn: [...task.dependsOn],
			areas: [...task.areas],
			mode: task.mode,
			status: task.status,
			evidence: [...task.evidence],
		})),
		approved: flow.approved,
		archived: flow.archived,
	};
}

function decodeFlow(data: unknown): Flow | undefined {
	// Trust boundary: stored session custom entry data is untyped JSON.
	if (!isRecord(data)) return undefined;
	const mode = data.mode;
	if (mode !== "direct" && mode !== "guided" && mode !== "autonomous") return undefined;
	if (typeof data.brief !== "string" || typeof data.prd !== "string") return undefined;
	if (typeof data.approved !== "boolean" || typeof data.archived !== "boolean") return undefined;
	if (!Array.isArray(data.tasks) || data.tasks.length > MAX_TASKS) return undefined;

	const tasks: Task[] = [];
	for (let i = 0; i < data.tasks.length; i++) {
		const decoded = decodeTask(data.tasks[i], "stored", i);
		if (!decoded.ok) return undefined;
		tasks.push(decoded.task);
	}
	const flow: Flow = {
		mode,
		brief: data.brief,
		prd: data.prd,
		tasks,
		approved: data.approved,
		archived: data.archived,
	};
	if (validateFlowInvariants(flow)) return undefined;
	return flow;
}

function decodeTask(
	raw: unknown,
	kind: "draft" | "stored",
	index: number,
): { ok: true; task: Task } | { ok: false; error: string } {
	// Trust boundary: JSON draft input or stored session custom entry item.
	if (!isRecord(raw)) return { ok: false, error: `Task at index ${index} must be an object` };
	if (typeof raw.id !== "string") return { ok: false, error: `Task at index ${index} has invalid id` };
	if (typeof raw.title !== "string") return { ok: false, error: `Task "${raw.id}" has invalid title` };
	const mode = raw.mode;
	if (mode !== "afk" && mode !== "human") return { ok: false, error: `Task "${raw.id}" has invalid mode` };

	const criteria = readStringArray(raw.criteria, MAX_CRITERIA);
	if (!criteria) return { ok: false, error: `Task "${raw.id}" has invalid criteria` };

	const dependsOn = readStringArray(raw.dependsOn, MAX_DEPENDS_ON);
	if (!dependsOn) return { ok: false, error: `Task "${raw.id}" has invalid dependsOn` };

	const areas = readStringArray(raw.areas, MAX_AREAS);
	if (!areas) return { ok: false, error: `Task "${raw.id}" has invalid areas` };

	let status: Task["status"] = "todo";
	let evidence: string[] = [];
	if (kind === "stored") {
		const rawStatus = raw.status;
		if (
			rawStatus !== "todo" &&
			rawStatus !== "running" &&
			rawStatus !== "review" &&
			rawStatus !== "done" &&
			rawStatus !== "blocked"
		) {
			return { ok: false, error: `Task "${raw.id}" has invalid status` };
		}
		const storedEvidence = readStringArray(raw.evidence, MAX_EVIDENCE);
		if (!storedEvidence) return { ok: false, error: `Task "${raw.id}" has invalid evidence` };
		status = rawStatus;
		evidence = storedEvidence;
	}

	return {
		ok: true,
		task: {
			id: raw.id,
			title: kind === "draft" ? raw.title.trim() : raw.title,
			criteria: kind === "draft" ? criteria.map((item) => item.trim()) : criteria,
			dependsOn,
			areas: kind === "draft" ? areas.map((item) => item.trim()) : areas,
			mode,
			status,
			evidence,
		},
	};
}

function validateFlowInvariants(flow: Flow): string | undefined {
	if (flow.brief.length > MAX_BRIEF_CHARS) {
		return `Brief exceeds maximum size of ${MAX_BRIEF_CHARS} characters`;
	}
	if (flow.prd.length > MAX_PRD_CHARS) {
		return `PRD exceeds maximum size of ${MAX_PRD_CHARS} characters`;
	}
	if (flow.tasks.length > MAX_TASKS) {
		return `Task count exceeds maximum of ${MAX_TASKS}`;
	}
	return validateTaskGraph(flow.tasks, flow.brief.length + flow.prd.length);
}

function validateTaskGraph(tasks: Task[], initialChars: number): string | undefined {
	let totalChars = initialChars;
	const taskMap = new Map<string, Task>();

	for (const task of tasks) {
		if (!SAFE_ID_RE.test(task.id)) {
			return `Unsafe task id "${task.id}"`;
		}
		if (taskMap.has(task.id)) {
			return `Duplicate task id "${task.id}"`;
		}
		if (task.title.trim().length === 0 || task.title.length > MAX_TITLE_CHARS) {
			return `Task "${task.id}" has invalid title length`;
		}
		if (task.criteria.length === 0 || task.criteria.length > MAX_CRITERIA) {
			return `Task "${task.id}" must have between 1 and ${MAX_CRITERIA} criteria`;
		}
		for (const criterion of task.criteria) {
			if (criterion.trim().length === 0 || criterion.length > MAX_CRITERION_CHARS) {
				return `Task "${task.id}" has invalid criterion`;
			}
			totalChars += criterion.length;
		}
		if (task.areas.length === 0 || task.areas.length > MAX_AREAS) {
			return `Task "${task.id}" must have between 1 and ${MAX_AREAS} areas`;
		}
		for (const area of task.areas) {
			if (area.trim().length === 0 || area.length > MAX_AREA_CHARS) {
				return `Task "${task.id}" has invalid area`;
			}
			totalChars += area.length;
		}
		if (task.dependsOn.length > MAX_DEPENDS_ON) {
			return `Task "${task.id}" exceeds maximum of ${MAX_DEPENDS_ON} dependencies`;
		}
		for (const dep of task.dependsOn) {
			if (!SAFE_ID_RE.test(dep)) {
				return `Task "${task.id}" has unsafe dependency id "${dep}"`;
			}
			totalChars += dep.length;
		}
		if (task.evidence.length > MAX_EVIDENCE) {
			return `Task "${task.id}" exceeds maximum of ${MAX_EVIDENCE} evidence items`;
		}
		for (const item of task.evidence) {
			if (item.length > MAX_EVIDENCE_CHARS) {
				return `Task "${task.id}" has oversized evidence item`;
			}
			totalChars += item.length;
		}
		totalChars += task.id.length + task.title.length;
		if (totalChars > MAX_TOTAL_TEXT_CHARS) {
			return `Flow state exceeds maximum total text size of ${MAX_TOTAL_TEXT_CHARS} characters`;
		}
		taskMap.set(task.id, task);
	}

	for (const task of tasks) {
		for (const dep of task.dependsOn) {
			if (!taskMap.has(dep)) {
				return `Task "${task.id}" depends on missing task "${dep}"`;
			}
		}
	}

	const cycleId = findCycle(taskMap);
	if (cycleId) {
		return `Dependency cycle detected involving task "${cycleId}"`;
	}
	return undefined;
}

function findCycle(taskMap: Map<string, Task>): string | undefined {
	// 0 = unvisited, 1 = visiting (on current stack), 2 = visited (acyclic)
	const state = new Map<string, 1 | 2>();

	function visit(id: string): string | undefined {
		const current = state.get(id);
		if (current === 1) return id;
		if (current === 2) return undefined;
		state.set(id, 1);
		const task = taskMap.get(id)!;
		for (const dep of task.dependsOn) {
			const cycle = visit(dep);
			if (cycle) return cycle;
		}
		state.set(id, 2);
		return undefined;
	}

	for (const id of taskMap.keys()) {
		const cycle = visit(id);
		if (cycle) return cycle;
	}
	return undefined;
}

function readStringArray(value: unknown, maxLength: number): string[] | undefined {
	if (!Array.isArray(value) || value.length > maxLength) return undefined;
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") return undefined;
		out.push(item);
	}
	return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
