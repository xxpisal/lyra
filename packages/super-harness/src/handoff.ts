const HANDOFF_TAG_RE = /<handoff_note>([\s\S]*?)<\/handoff_note>/i;
const DEFAULT_FALLBACK_MAX_CHARS = 1500;

/** Prompt addendum instructing every sub-harness to return a concise handoff note for the orchestrator / next phase. */
export const HANDOFF_NOTE_INSTRUCTION = [
	"",
	"## Handoff Note Requirement",
	"End your final response with a concise `<handoff_note>...</handoff_note>` block (3-8 bullet lines) summarizing:",
	"- Outcome & key findings or changes made",
	"- Exact file paths, symbols, or URLs touched",
	"- Open risks, blockers, or recommended next step",
	"Keep `<handoff_note>` compact so the lead orchestrator or next phase starts with clean context.",
].join("\n");

/**
 * Extract the concise `<handoff_note>` block from a sub-harness's output.
 * Falls back to a bounded tail excerpt when the model did not emit an explicit tag.
 */
export function extractHandoffNote(output: string, maxFallbackChars = DEFAULT_FALLBACK_MAX_CHARS): string {
	const trimmed = output.trim();
	if (!trimmed) return "";

	const match = HANDOFF_TAG_RE.exec(trimmed);
	if (match?.[1]) {
		return match[1].trim();
	}

	if (trimmed.length <= maxFallbackChars) {
		return trimmed;
	}
	return `…${trimmed.slice(trimmed.length - maxFallbackChars).trimStart()}`;
}

/** Format accumulated handoff notes from earlier phases for injection into the next phase's clean context. */
export function formatPhaseHandoffHistory(
	entries: ReadonlyArray<{ index: number; phase?: string; harnessId: string; handoffNote: string }>,
): string {
	if (entries.length === 0) return "";
	return entries
		.map((entry) => {
			const label = entry.phase ? `${entry.phase} (${entry.harnessId})` : entry.harnessId;
			return `### Phase ${entry.index + 1}: ${label}\n${entry.handoffNote || "(no handoff note)"}`;
		})
		.join("\n\n");
}
