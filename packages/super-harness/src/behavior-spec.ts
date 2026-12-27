/** Checkable procedure for a Lyra run. Compliance is not proof the result is correct. */

export const BEHAVIOR_SPEC = [
	{
		id: "review-depth",
		trigger: "The task touches schema, API, security, or persistent data.",
		action: "Raise reasoning one step unless the user or specialist pinned it.",
	},
	{
		id: "fresh-evidence",
		trigger: "A cited file changed after it was read.",
		action: "Mark that file for recheck and do not reuse the old conclusion.",
	},
	{
		id: "real-verification",
		trigger: "Code changed.",
		action: "Run the relevant check. Another specialist agreeing does not count.",
	},
	{
		id: "unfinished-work",
		trigger: "A budget or turn limit stops the run.",
		action: "Say exactly what was not verified.",
	},
	{
		id: "no-self-edit",
		trigger: "A run proposes a change to Lyra.",
		action: "Apply that change only after the same proposal is approved.",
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
		"Follow these rules on every run. A matching rule is not proof the result is correct.",
		"Do not parallelize steps that depend on each other. Remove only duplicated context, never evidence or a required check.",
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
