import { describe, expect, it } from "vitest";
import {
	type BehaviorObservation,
	checkBehaviorSpec,
	formatBehaviorSpecForPrompt,
	unfinishedWorkDisclosure,
} from "../src/behavior-spec.ts";

const quiet: BehaviorObservation = {
	riskyTask: false,
	reasoningRaised: false,
	reasoningPinned: false,
	citedFileChanged: false,
	recheckMarked: false,
	codeChanged: false,
	realCheckRan: false,
	peerAgreementOnly: false,
	stoppedByLimit: false,
	unfinishedDisclosed: false,
	selfEditApplied: false,
	selfEditApproved: false,
};

describe("behavior spec", () => {
	it("states the procedure without treating compliance as correctness", () => {
		const prompt = formatBehaviorSpecForPrompt();
		expect(prompt).toContain("not proof the result is correct");
		expect(prompt).toContain("Do not parallelize steps that depend on each other");
		expect(prompt).toContain("Another specialist agreeing does not count");
	});

	it("does not fail rules whose trigger did not occur", () => {
		expect(checkBehaviorSpec(quiet).every((check) => !check.applied && check.followed)).toBe(true);
	});

	it("requires the action only when the trigger occurred", () => {
		const missed = checkBehaviorSpec({
			...quiet,
			riskyTask: true,
			citedFileChanged: true,
			codeChanged: true,
			peerAgreementOnly: true,
			stoppedByLimit: true,
			selfEditApplied: true,
		});
		expect(missed.map((check) => [check.id, check.followed])).toEqual([
			["review-depth", false],
			["fresh-evidence", false],
			["real-verification", false],
			["unfinished-work", false],
			["no-self-edit", false],
		]);

		const followed = checkBehaviorSpec({
			...quiet,
			riskyTask: true,
			reasoningPinned: true,
			citedFileChanged: true,
			recheckMarked: true,
			codeChanged: true,
			realCheckRan: true,
			stoppedByLimit: true,
			unfinishedDisclosed: true,
			selfEditApplied: true,
			selfEditApproved: true,
		});
		expect(followed.every((check) => check.applied && check.followed)).toBe(true);
	});

	it("does not count peer agreement as verification", () => {
		const [verification] = checkBehaviorSpec({
			...quiet,
			codeChanged: true,
			realCheckRan: true,
			peerAgreementOnly: true,
		}).filter((check) => check.id === "real-verification");
		expect(verification).toEqual({ id: "real-verification", applied: true, followed: false });
	});

	it("names unfinished work when a limit stops the run", () => {
		expect(unfinishedWorkDisclosure()).toContain("not a completed or verified result");
	});
});
