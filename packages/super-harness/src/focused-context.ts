// Narrow optional project context only for a single, identifiable lookup.
import type { DecisionEntry, FeatureMapEntry } from "./types.ts";

interface ProjectContext {
	features: readonly FeatureMapEntry[];
	decisions: readonly DecisionEntry[];
}

const lookup =
	/^(?:find|list|locate|look up|summari[sz]e|explain|what is|where is|read|show(?: me)?|describe) (?:the )?(.+?)(?: (?:feature|files?|implementation|implemented|defined|located|flow))?[?.]?$/i;
const risky =
	/\b(?:and|or|then|using|via|use|ask|route|delegate|harness|agent|agy|review|audit|debug|fix|change|design|deploy|refactor|production|critical|concurrency|race|performance|database|schemas?|apis?|persistent|data loss|destructive|risk|risky|incident|privacy|access control|uncertain|unknown)\b|security|auth|migrat|architect|crypt|vulnerab|permission|secret|credential|password|payment|billing/i;

/** Keep the normal prompt on ambiguous requests, including unmatched or multiple topics. */
export function focusProjectContext(prompt: string, project: ProjectContext): ProjectContext {
	if (prompt.length > 240 || /[\r\n;:@]/.test(prompt) || risky.test(prompt)) return project;
	const topic = lookup.exec(prompt.trim())?.[1].toLowerCase();
	if (!topic || topic.length < 3) return project;

	const matches = (value: string) => value.toLowerCase() === topic;
	const features = project.features.filter(
		(feature) =>
			matches(feature.id) || matches(feature.name) || matches(feature.userPath) || feature.entryFiles.some(matches),
	);
	if (features.length > 1) return project;
	const feature = features[0];
	// A neutral alias can still identify a sensitive feature (e.g. "Profile" -> "auth").
	if (feature && (risky.test(feature.id) || risky.test(feature.name))) return project;
	// A substring in free text alone is weak evidence (e.g. "list all" matches "small").
	if (!feature && !project.decisions.some((entry) => matches(entry.title) || entry.files?.some(matches)))
		return project;
	const topics = feature ? [topic, feature.id.toLowerCase(), feature.name.toLowerCase()] : [topic];
	const related = (entry: DecisionEntry) => {
		const title = entry.title.toLowerCase();
		const decision = entry.decision.toLowerCase();
		return (
			topics.some((term) => title.includes(term) || decision.includes(term)) ||
			entry.files?.some((file) => matches(file) || feature?.entryFiles.includes(file))
		);
	};

	// /learn stores project-wide conventions as decisions. Never filter them out.
	const decisions = project.decisions.filter(
		(entry) =>
			entry.expectedPain === "high" ||
			entry.rationale === "Saved via /learn for future Lyra sessions." ||
			related(entry),
	);
	return { features, decisions };
}
