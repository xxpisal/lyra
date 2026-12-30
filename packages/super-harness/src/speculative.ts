// Speculative Best-of-N execution: run isolated candidates in parallel and pick winner deterministically.

export interface SpeculativeCandidateResult {
	candidateId: string;
	workspacePath: string;
	checksPassed: boolean;
	/** Optional mutation-check pass (true = tests caught a real mutation). */
	mutationPassed?: boolean;
	/** Total changed lines (additions + deletions); smaller clean diff wins ties. */
	diffLines: number;
	/** Total changed files; smaller blast radius wins secondary ties. */
	changedFiles: number;
	costUsd: number;
	evidence: string[];
}

export type SpeculativeSelection =
	| {
			kind: "selected";
			winner: SpeculativeCandidateResult;
			discarded: SpeculativeCandidateResult[];
			reason: string;
	  }
	| {
			kind: "none_passed";
			candidates: SpeculativeCandidateResult[];
			reason: string;
	  };

/**
 * Deterministically rank verified candidates without letting an LLM self-grade:
 * 1. Must pass all real checks (`checksPassed === true`).
 * 2. Prefer candidates that passed mutation verification (`mutationPassed === true`).
 * 3. Prefer smallest `diffLines`, then fewest `changedFiles`, then lowest `costUsd`.
 */
export function selectBestCandidate(candidates: readonly SpeculativeCandidateResult[]): SpeculativeSelection {
	const passing = candidates.filter((c) => c.checksPassed);
	if (passing.length === 0) {
		return {
			kind: "none_passed",
			candidates: [...candidates],
			reason: `0/${candidates.length} speculative candidates passed real verification checks.`,
		};
	}

	const ranked = [...passing].sort((a, b) => {
		const mutA = a.mutationPassed ? 1 : 0;
		const mutB = b.mutationPassed ? 1 : 0;
		if (mutA !== mutB) return mutB - mutA;
		if (a.diffLines !== b.diffLines) return a.diffLines - b.diffLines;
		if (a.changedFiles !== b.changedFiles) return a.changedFiles - b.changedFiles;
		return a.costUsd - b.costUsd;
	});

	const [winner, ...rest] = ranked;
	const failed = candidates.filter((c) => !c.checksPassed);
	const discarded = [...rest, ...failed];
	const mutTag = winner.mutationPassed ? ", mutation-verified" : "";
	return {
		kind: "selected",
		winner,
		discarded,
		reason: `Selected "${winner.candidateId}" (${passing.length}/${candidates.length} passed checks${mutTag}; diff: ${winner.diffLines} lines across ${winner.changedFiles} file(s)).`,
	};
}

/** Run up to `maxCandidates` isolated branches concurrently, then select the deterministic winner. */
export async function runSpeculativeBestOfN(options: {
	candidateIds: readonly string[];
	runCandidate: (candidateId: string, signal?: AbortSignal) => Promise<SpeculativeCandidateResult>;
	cleanupDiscarded?: (candidate: SpeculativeCandidateResult) => Promise<void> | void;
	signal?: AbortSignal;
}): Promise<SpeculativeSelection> {
	options.signal?.throwIfAborted();
	const capped = options.candidateIds.slice(0, 4);
	const results = await Promise.all(capped.map((id) => options.runCandidate(id, options.signal)));
	const selection = selectBestCandidate(results);
	if (options.cleanupDiscarded) {
		const toClean = selection.kind === "selected" ? selection.discarded : selection.candidates;
		for (const candidate of toClean) {
			await options.cleanupDiscarded(candidate);
		}
	}
	return selection;
}
