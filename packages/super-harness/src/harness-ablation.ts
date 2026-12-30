// AIE 2026 "Shrink-the-Harness" benchmark rule: A/B test harness layers and prune scaffolding that stops helping.

export interface HarnessRunMetrics {
	label: string;
	tasks: number;
	passed: number;
	avgCostUsd: number;
	avgTurns: number;
	manualTakeovers: number;
}

export type AblationRecommendation = "keep" | "prune" | "inconclusive";

export interface HarnessAblationResult {
	layerName: string;
	recommendation: AblationRecommendation;
	passRateDelta: number;
	costDeltaUsd: number;
	turnsDelta: number;
	takeoverDelta: number;
	reason: string;
}

/**
 * Compare a `withLayer` benchmark run against a `withoutLayer` baseline on the same model/task set.
 * - `keep`: pass rate improved by >= 2% OR manual takeovers dropped while pass rate held steady.
 * - `prune`: pass rate is equal or worse AND cost or turns increased (dead scaffolding).
 * - `inconclusive`: too few tasks (< 5) or mixed trade-off requiring human judgment.
 */
export function compareHarnessAblation(
	layerName: string,
	withLayer: HarnessRunMetrics,
	withoutLayer: HarnessRunMetrics,
): HarnessAblationResult {
	const passA = withLayer.tasks > 0 ? withLayer.passed / withLayer.tasks : 0;
	const passB = withoutLayer.tasks > 0 ? withoutLayer.passed / withoutLayer.tasks : 0;
	const passRateDelta = passA - passB;
	const costDeltaUsd = withLayer.avgCostUsd - withoutLayer.avgCostUsd;
	const turnsDelta = withLayer.avgTurns - withoutLayer.avgTurns;
	const takeoverDelta = withLayer.manualTakeovers - withoutLayer.manualTakeovers;

	if (Math.min(withLayer.tasks, withoutLayer.tasks) < 5) {
		return {
			layerName,
			recommendation: "inconclusive",
			passRateDelta,
			costDeltaUsd,
			turnsDelta,
			takeoverDelta,
			reason: `Need at least 5 comparable tasks per arm to decide whether to keep or prune "${layerName}".`,
		};
	}

	if (passRateDelta >= 0.02 || (passRateDelta >= 0 && takeoverDelta < 0)) {
		return {
			layerName,
			recommendation: "keep",
			passRateDelta,
			costDeltaUsd,
			turnsDelta,
			takeoverDelta,
			reason: `Keep "${layerName}": pass rate ${(passRateDelta * 100).toFixed(1)}%, takeovers ${takeoverDelta >= 0 ? `+${takeoverDelta}` : takeoverDelta}.`,
		};
	}

	if (passRateDelta <= 0 && (costDeltaUsd >= 0 || turnsDelta >= 0) && takeoverDelta >= 0) {
		return {
			layerName,
			recommendation: "prune",
			passRateDelta,
			costDeltaUsd,
			turnsDelta,
			takeoverDelta,
			reason: `Prune "${layerName}": no pass-rate gain (${(passRateDelta * 100).toFixed(1)}%) while adding $${costDeltaUsd.toFixed(3)}/task and ${turnsDelta.toFixed(1)} turns.`,
		};
	}

	return {
		layerName,
		recommendation: "inconclusive",
		passRateDelta,
		costDeltaUsd,
		turnsDelta,
		takeoverDelta,
		reason: `Mixed trade-off for "${layerName}" (pass ${(passRateDelta * 100).toFixed(1)}%, cost $${costDeltaUsd.toFixed(3)}, turns ${turnsDelta.toFixed(1)}). Inspect task diffs.`,
	};
}

export function formatHarnessAblation(result: HarnessAblationResult): string {
	return [
		`Shrink-the-Harness Ablation: ${result.layerName} -> ${result.recommendation.toUpperCase()}`,
		`Pass delta: ${(result.passRateDelta * 100).toFixed(1)}% · Cost delta: $${result.costDeltaUsd.toFixed(3)} · Turns delta: ${result.turnsDelta.toFixed(1)} · Takeovers: ${result.takeoverDelta}`,
		`Reason: ${result.reason}`,
	].join("\n");
}
