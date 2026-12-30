// Branch-local task milestones. Pi's messages remain the evidence, including after a crash before settlement.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentSettledEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BUILTIN_SUB_HARNESSES } from "./presets.ts";
import { BUILTIN_READONLY_TOOLS } from "./schema.ts";
import { extractStopReportEvidence, MAX_COMPLETED_CHECKS, MAX_UNFINISHED_STEPS } from "./worker-reports.ts";

export const taskEntryType = "super-harness:recovery:task:v1";
export const followUp =
	"Continue the last user task on this branch. Review the transcript and verify current state first. Do not replay interrupted calls or repeat side effects. If uncertain, stop and ask me. Respect all existing budgets and permissions.";

// Display classification only. Execution exemptions also require the actual tool binding.
export const inspectionTools: ReadonlySet<string> = new Set<string>([
	...BUILTIN_READONLY_TOOLS,
	"get_feature_map",
	"list_harnesses",
	"audit_harnesses",
	"check_statechart",
]);
const milestoneLimit = 8;

type Milestone = {
	stage: "inspect" | "change" | "execute" | "delegate" | "other";
	result: "ok" | "error";
};
type Result = "interrupted" | "cancelled" | "error" | "truncated" | "responded";
type Snapshot = {
	task: string;
	evidence: string;
	milestones: Milestone[];
	result: Result;
	remaining: "verify" | "review-failures" | "finish";
};

/** Rebuild the latest task from the selected branch; saved reports never substitute for evidence. */
export function taskProgress(branch: SessionEntry[], settlement?: AgentSettledEvent) {
	const index = latestRequest(branch);
	if (index < 0) return;
	const id = branch[index].id;
	const task = recoveryKey(id);
	const milestones: Milestone[] = [];
	const observations: string[] = [];
	const unfinishedSteps: string[] = [];
	let result: Result = "interrupted";
	let evidence = id;
	let discarded = false;
	let stale = false;
	let failed = false;
	// Keep v1 snapshots about tool transport only; derive worker failures separately on every restart.
	let incompleteWorker = false;
	function snapshot(): Snapshot {
		return {
			task,
			evidence: recoveryKey(evidence),
			milestones,
			result,
			remaining: failed || result === "error" ? "review-failures" : result === "responded" ? "verify" : "finish",
		};
	}

	for (let i = index + 1; i < branch.length; i++) {
		const entry = branch[i];
		if (entry.type === "custom" && entry.customType === taskEntryType) {
			const data: unknown = entry.data;
			if (isDeepStrictEqual(data, { task, evidence: recoveryKey(evidence), result: "discarded" })) {
				discarded = true;
				break;
			}
			// Escape can settle without a final assistant message. All other fields must match the transcript.
			if (data && typeof data === "object" && "result" in data && data.result === "cancelled") result = "cancelled";
			if (!isDeepStrictEqual(data, snapshot())) stale = true;
			continue;
		}
		// A custom trigger or branch summary can change which request the model sees. Edits can hide
		// tool results even when the original user message is still present.
		if (entry.type === "custom_message" || entry.type === "branch_summary" || entry.type === "context_edit")
			stale = true;
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user") {
			evidence = entry.id;
			result = "interrupted";
		} else if (message.role === "assistant") {
			evidence = entry.id;
			switch (message.stopReason) {
				case "stop":
					result = "responded";
					break;
				case "aborted":
					result = "cancelled";
					break;
				case "error":
					result = "error";
					break;
				case "length":
					result = "truncated";
					break;
				default:
					result = "interrupted";
			}
		} else if (message.role === "toolResult") {
			evidence = entry.id;
			result = "interrupted";
			const report =
				message.toolName === "invoke_harness" || message.toolName === "run_swarm"
					? extractStopReportEvidence(message.details)
					: undefined;
			failed ||= message.isError;
			if (milestones.length === milestoneLimit) milestones.shift();
			milestones.push({ stage: stage(message.toolName), result: message.isError ? "error" : "ok" });
			if (report) {
				incompleteWorker ||= report.incomplete;
				for (const check of report.observations) {
					if (observations.includes(check)) continue;
					if (observations.length === MAX_COMPLETED_CHECKS) observations.shift();
					observations.push(check);
				}
				for (const step of report.unfinishedSteps) {
					if (unfinishedSteps.includes(step)) continue;
					if (unfinishedSteps.length === MAX_UNFINISHED_STEPS) unfinishedSteps.shift();
					unfinishedSteps.push(step);
				}
			}
		}
	}
	if (settlement?.aborted) result = "cancelled";
	return { id, snapshot: snapshot(), discarded, stale, incompleteWorker, observations, unfinishedSteps };
}

function latestRequest(branch: SessionEntry[]): number {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const { content } = entry.message;
		const text = (
			typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("")
		).trim();
		if (text === followUp) continue;
		// Never fall back to an older task if the newest request lacks usable text.
		return text ? index : -1;
	}
	return -1;
}

/** Keep session and provider identifiers out of recovery records. */
export function recoveryKey(id: string): string {
	return createHash("sha256").update(id).digest("hex").slice(0, 24);
}

const specialistNames = new Set(BUILTIN_SUB_HARNESSES.map(({ id }) => id));

/** Only display known requested roles, never arbitrary identifiers, paths, prompts or commands. */
export function requestedSpecialists(tool: string, input: Record<string, unknown>): string {
	const names = new Set<string>();
	function add(id: unknown) {
		names.add(typeof id === "string" && specialistNames.has(id) ? id : "unknown");
	}
	function batch(tasks: unknown) {
		if (!Array.isArray(tasks)) return;
		for (const task of tasks) add(task?.harnessId);
	}
	if (tool === "invoke_harness") {
		if (input.harnessId !== undefined) add(input.harnessId);
		batch(input.tasks);
		batch(input.chain);
	} else if (tool === "run_swarm") {
		batch(input.surfaceTasks);
		batch(input.patternTasks);
		add(input.judgeHarnessId ?? "triage");
	}
	return [...names].join(", ");
}

/** Recover labels for saved calls without adding arguments to the journal. Ambiguous IDs stay anonymous. */
export function specialistLabels(branch: SessionEntry[], effects: ReadonlyMap<string, { tool: string }>) {
	const labels = new Map<string, string>();
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const part of entry.message.content) {
			if (part.type !== "toolCall" || (part.name !== "invoke_harness" && part.name !== "run_swarm")) continue;
			const key = recoveryKey(part.id);
			if (effects.get(key)?.tool !== part.name) continue;
			labels.set(key, labels.has(key) ? "" : requestedSpecialists(part.name, part.arguments));
		}
	}
	return labels;
}

function stage(tool: string): Milestone["stage"] {
	if (inspectionTools.has(tool)) return "inspect";
	if (tool === "edit" || tool === "write") return "change";
	if (tool === "bash" || tool === "powershell") return "execute";
	if (tool === "invoke_harness" || tool === "run_swarm" || tool === "agy") return "delegate";
	return "other";
}

/** Report tool-level observations, never infer that the task succeeded from a normal model stop. */
export function describeProgress(progress: ReturnType<typeof taskProgress>, run: "active" | "idle" = "idle"): string {
	if (!progress) return "No user task on this branch.";
	if (progress.discarded) return "Task progress discarded. No task to resume.";
	if (progress.stale) return "Stale task evidence. Review the transcript and state before starting a new task.";
	const { task, milestones, result, remaining } = progress.snapshot;
	const { observations, unfinishedSteps } = progress;
	const next = {
		verify: "verify the response against the request; completion not established",
		"review-failures": "review errors, check current state and identify unfinished work",
		finish: "check the last observed state and finish the outstanding request",
	};
	const stages = milestones
		.map(({ stage, result }) =>
			stage === "delegate" && result === "ok" ? "delegate: returned" : `${stage}: ${result}`,
		)
		.join(" → ");
	const reports = `Recent tool reports: ${stages || "none"}.`;
	if (run === "active") return `Task ${task}: running.\n${reports}`;
	return [
		`Task ${task}: ${result}.`,
		reports,
		...(progress.incompleteWorker ? ["At least one delegated worker failed or was aborted."] : []),
		...(observations.length
			? [`Unverified check observations:\n${observations.map((item) => `- ${item}`).join("\n")}`]
			: []),
		...(unfinishedSteps.length
			? [`Unfinished steps (unverified):\n${unfinishedSteps.map((item) => `- ${item}`).join("\n")}`]
			: []),
		`Remaining: ${next[progress.incompleteWorker ? "review-failures" : remaining]}.`,
		"/recovery resume | /recovery discard",
	].join("\n");
}
