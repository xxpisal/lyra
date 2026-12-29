/** Checkable procedure for a Lyra run. Compliance is not proof the result is correct. */

export const BEHAVIOR_SPEC = [
	{
		id: "review-depth",
		trigger: "Schema/API/security/persistent data:",
		action: "raise reasoning one step unless user/specialist pinned.",
	},
	{
		id: "fresh-evidence",
		trigger: "Cited file changed since read:",
		action: "flag for recheck; discard old conclusion.",
	},
	{
		id: "real-verification",
		trigger: "Code changed:",
		action: "run relevant check. Another specialist agreeing does not count.",
	},
	{
		id: "unfinished-work",
		trigger: "Budget/turn cutoff:",
		action: "state exactly what remains unverified.",
	},
	{
		id: "no-self-edit",
		trigger: "Lyra self-edits:",
		action: "require approval of that exact proposal first.",
	},
] as const;

export type BehaviorRuleId = (typeof BEHAVIOR_SPEC)[number]["id"];

/** Facts a trace can show. This is not a claim that the work is correct. */
export type BehaviorObservation = {
	riskyTask: boolean;
	reasoningRaised: boolean;
	reasoningPinned: boolean;
	citedFileChanged: boolean;
	recheckMarked: boolean;
	codeChanged: boolean;
	realCheckRan: boolean;
	peerAgreementOnly: boolean;
	stoppedByLimit: boolean;
	unfinishedDisclosed: boolean;
	selfEditApplied: boolean;
	selfEditApproved: boolean;
};

export type BehaviorCheck = {
	id: BehaviorRuleId;
	applied: boolean;
	followed: boolean;
};

const UNVERIFIED_LIMIT =
	"Unverified: the run stopped at a budget or turn limit. Partial output is not a completed or verified result.";

/** Tell the model the procedure. Checking it still requires a trace. */
export function formatBehaviorSpecForPrompt(): string {
	const rules = BEHAVIOR_SPEC.map((rule) => `- ${rule.trigger} ${rule.action}`).join("\n");
	return [
		"### Behavior spec",
		"Mandatory every run; compliance is not proof the result is correct.",
		"Do not parallelize steps that depend on each other. Trim only duplicates, never evidence or required checks.",
		rules,
	].join("\n");
}

/** Disclosure attached when a limit stops a specialist before the task is finished. */
export function unfinishedWorkDisclosure(): string {
	return UNVERIFIED_LIMIT;
}

/** Score only whether each applicable rule was followed. */
export function checkBehaviorSpec(observation: BehaviorObservation): BehaviorCheck[] {
	return [
		{
			id: "review-depth",
			applied: observation.riskyTask,
			followed: !observation.riskyTask || observation.reasoningPinned || observation.reasoningRaised,
		},
		{
			id: "fresh-evidence",
			applied: observation.citedFileChanged,
			followed: !observation.citedFileChanged || observation.recheckMarked,
		},
		{
			id: "real-verification",
			applied: observation.codeChanged,
			followed: !observation.codeChanged || (observation.realCheckRan && !observation.peerAgreementOnly),
		},
		{
			id: "unfinished-work",
			applied: observation.stoppedByLimit,
			followed: !observation.stoppedByLimit || observation.unfinishedDisclosed,
		},
		{
			id: "no-self-edit",
			applied: observation.selfEditApplied || observation.selfEditApproved,
			followed: !observation.selfEditApplied || observation.selfEditApproved,
		},
	];
}
