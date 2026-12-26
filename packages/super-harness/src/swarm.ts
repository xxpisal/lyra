import { addUsage, createEmptyUsage, type RunSubHarnessOptions, type SubHarnessRunner } from "./runner.ts";
import { resolveToolLoadout } from "./schema.ts";
import type {
	SubHarnessRunResult,
	SubHarnessSpec,
	SubHarnessTask,
	SubHarnessUsage,
	SwarmTriageBucket,
} from "./types.ts";

export interface SwarmRunRequest {
	/** Surface-area agents (one agent per system/log/repo surface). */
	surfaceTasks: SubHarnessTask[];
	/** Optional cross-surface pattern agents that trace a specific attack or failure signature across systems. */
	patternTasks?: SubHarnessTask[];
	/** Judge harness ID used to correlate findings into triage buckets. Default: `"triage"`. */
	judgeHarnessId?: string;
	/** Optional overall goal or incident context passed to the triage judge. */
	judgeContext?: string;
	/** Max concurrent worker agents during fan-out. Default: 4. */
	concurrency?: number;
}

export interface SwarmRunOutcome {
	bucket: SwarmTriageBucket;
	surfaceResults: SubHarnessRunResult[];
	patternResults: SubHarnessRunResult[];
	failedSurfaces: string[];
	judgeResult?: SubHarnessRunResult;
	summary: string;
	usage: SubHarnessUsage;
}

const TRIAGE_TAG_REGEX = /<triage\s+bucket="(page_now|queue_review|clean_run)">([\s\S]*?)<\/triage>/i;

/**
 * Parse a triage judge's output and enforce the deterministic all-clear guard:
 * never return `clean_run` if any surface or pattern agent failed or was aborted.
 */
export function parseTriageDecision(
	output: string,
	failedSurfacesCount: number,
): { bucket: SwarmTriageBucket; summary: string } {
	const match = TRIAGE_TAG_REGEX.exec(output);
	const rawBucket = match?.[1]?.toLowerCase() as "page_now" | "queue_review" | "clean_run" | undefined;
	const summary = (match?.[2] ?? output).trim();

	if (rawBucket === "page_now") {
		return { bucket: "page_now", summary };
	}
	if (failedSurfacesCount > 0) {
		return {
			bucket: "degraded",
			summary:
				summary ||
				`Swarm run degraded: ${failedSurfacesCount} source(s) failed or aborted. Never treat partial telemetry as all clear.`,
		};
	}
	if (rawBucket === "queue_review" || rawBucket === "clean_run") {
		return { bucket: rawBucket, summary };
	}
	return { bucket: "queue_review", summary };
}

function formatWorkerReport(label: string, result: SubHarnessRunResult): string {
	const phase = result.phase ? `:${result.phase}` : "";
	switch (result.kind) {
		case "completed":
			return `### [${label}] ${result.harnessId}${phase} (ok)\n${result.handoffNote || result.output || "(no output)"}`;
		case "failed":
			return `### [${label}] ${result.harnessId}${phase} (FAILED: ${result.error})\n${result.handoffNote || result.partialOutput || "(no partial output)"}`;
		case "aborted":
			return `### [${label}] ${result.harnessId}${phase} (ABORTED)\n${result.handoffNote || result.partialOutput || "(no partial output)"}`;
	}
}

/**
 * Execute the Composio swarm pattern:
 * 1. Parallel fan-out across surface-area agents and cross-surface pattern agents.
 * 2. Deterministic health check across all queried surfaces.
 * 3. Triage judge correlation into `page_now`, `queue_review`, `clean_run`, or `degraded`.
 */
export async function runSwarm(
	runner: SubHarnessRunner,
	request: SwarmRunRequest,
	options: RunSubHarnessOptions = {},
): Promise<SwarmRunOutcome> {
	const surfaceTasks = request.surfaceTasks;
	const patternTasks = request.patternTasks ?? [];
	const allTasks = [...surfaceTasks, ...patternTasks];
	const usage = createEmptyUsage();

	if (allTasks.length === 0) {
		return {
			bucket: "degraded",
			surfaceResults: [],
			patternResults: [],
			failedSurfaces: [],
			summary: "No surface or pattern tasks were provided to run_swarm.",
			usage,
		};
	}

	const fanout = await runner.execute(
		{ kind: "parallel", tasks: allTasks, concurrency: request.concurrency },
		options,
	);
	addUsage(usage, fanout.usage);

	const surfaceResults = fanout.results.slice(0, surfaceTasks.length);
	const patternResults = fanout.results.slice(surfaceTasks.length);

	const failedSurfaces: string[] = [];
	for (const res of [...surfaceResults, ...patternResults]) {
		if (res.kind !== "completed") {
			const label = res.phase ? `${res.harnessId}:${res.phase}` : res.harnessId;
			failedSurfaces.push(label);
		}
	}

	const reportSections: string[] = [];
	if (request.judgeContext) {
		reportSections.push(`## Swarm Goal\n${request.judgeContext}`);
	}
	reportSections.push(
		`## Source Health\nSucceeded: ${allTasks.length - failedSurfaces.length}/${allTasks.length}` +
			(failedSurfaces.length > 0 ? `\nFailed/Aborted surfaces: ${failedSurfaces.join(", ")}` : ""),
	);
	if (surfaceResults.length > 0) {
		reportSections.push(
			`## Surface-Area Reports\n${surfaceResults.map((r, i) => formatWorkerReport(`surface-${i + 1}`, r)).join("\n\n")}`,
		);
	}
	if (patternResults.length > 0) {
		reportSections.push(
			`## Cross-Surface Pattern Reports\n${patternResults.map((r, i) => formatWorkerReport(`pattern-${i + 1}`, r)).join("\n\n")}`,
		);
	}

	const judgeHarnessId = request.judgeHarnessId ?? "triage";
	const judgeOutcome = await runner.execute(
		{
			kind: "single",
			task: {
				harnessId: judgeHarnessId,
				phase: "judge",
				task: reportSections.join("\n\n"),
			},
		},
		options,
	);
	addUsage(usage, judgeOutcome.usage);

	const judgeResult = judgeOutcome.results[0];
	if (!judgeResult || judgeResult.kind !== "completed") {
		const judgeErr = judgeResult?.kind === "failed" ? judgeResult.error : "judge did not complete";
		return {
			bucket: "degraded",
			surfaceResults,
			patternResults,
			failedSurfaces: [...failedSurfaces, `${judgeHarnessId}:judge`],
			judgeResult,
			summary: `Swarm triage judge failed (${judgeErr}). Review surface reports manually.`,
			usage,
		};
	}

	const parsed = parseTriageDecision(judgeResult.output, failedSurfaces.length);
	return {
		bucket: parsed.bucket,
		surfaceResults,
		patternResults,
		failedSurfaces,
		judgeResult,
		summary: parsed.summary,
		usage,
	};
}

export interface HarnessOverlapFinding {
	aId: string;
	bId: string;
	similarity: number;
	sharedDomains: string[];
	sharedTools: string[];
	recommendation: string;
}

const STOP_WORDS = new Set([
	"the",
	"and",
	"for",
	"with",
	"that",
	"this",
	"from",
	"into",
	"your",
	"harness",
	"sub",
	"specialized",
	"agent",
	"tools",
	"tasks",
]);

function tokenize(text: string): Set<string> {
	const words = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.split(/\s+/)
		.filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
	return new Set(words);
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (a.size === 0 && b.size === 0) return 1;
	if (a.size === 0 || b.size === 0) return 0;
	let intersection = 0;
	for (const item of a) {
		if (b.has(item)) intersection += 1;
	}
	const union = a.size + b.size - intersection;
	return union === 0 ? 0 : intersection / union;
}

/**
 * Audit registered sub-harnesses for duplicate or heavily overlapping assignments
 * so redundant agents can be pruned to control token spend.
 */
export function auditHarnesses(
	specs: readonly SubHarnessSpec[],
	options: { threshold?: number; includeBuiltinPairs?: boolean } = {},
): HarnessOverlapFinding[] {
	const threshold = options.threshold ?? 0.55;
	const includeBuiltinPairs = options.includeBuiltinPairs ?? false;
	const findings: HarnessOverlapFinding[] = [];

	for (let i = 0; i < specs.length; i++) {
		for (let j = i + 1; j < specs.length; j++) {
			const a = specs[i];
			const b = specs[j];
			if (!includeBuiltinPairs && a.source.kind === "builtin" && b.source.kind === "builtin") {
				continue;
			}

			const domainsA = new Set(a.domains.map((d) => d.toLowerCase()));
			const domainsB = new Set(b.domains.map((d) => d.toLowerCase()));
			const toolsA = new Set(resolveToolLoadout(a.tools));
			const toolsB = new Set(resolveToolLoadout(b.tools));
			const keywordsA = tokenize(`${a.name} ${a.description}`);
			const keywordsB = tokenize(`${b.name} ${b.description}`);

			const domainSim = jaccard(domainsA, domainsB);
			const toolSim = jaccard(toolsA, toolsB);
			const keywordSim = jaccard(keywordsA, keywordsB);
			const similarity = Math.round((0.45 * domainSim + 0.35 * toolSim + 0.2 * keywordSim) * 100) / 100;

			if (similarity >= threshold) {
				const sharedDomains = [...domainsA].filter((d) => domainsB.has(d)).sort();
				const sharedTools = [...toolsA].filter((t) => toolsB.has(t)).sort();
				const removable =
					a.source.kind === "builtin" ? b.id : b.source.kind === "builtin" ? a.id : `${a.id} or ${b.id}`;
				findings.push({
					aId: a.id,
					bId: b.id,
					similarity,
					sharedDomains,
					sharedTools,
					recommendation: `High overlap (${Math.round(similarity * 100)}%). Consider removing or consolidating ${removable} with delete_harness.`,
				});
			}
		}
	}

	return findings.sort((x, y) => y.similarity - x.similarity);
}

/** Format harness overlap findings into a concise report for CLI notifications or tool results. */
export function formatHarnessAudit(findings: readonly HarnessOverlapFinding[]): string {
	if (findings.length === 0) {
		return "No redundant or overlapping sub-harnesses detected.";
	}
	return findings
		.map((f) => {
			const domains =
				f.sharedDomains.length > 0 ? `shared domains: ${f.sharedDomains.join(", ")}` : "no shared domains";
			const tools = f.sharedTools.length > 0 ? `shared tools: ${f.sharedTools.join(", ")}` : "no shared tools";
			return `- \`${f.aId}\` <-> \`${f.bId}\` (${Math.round(f.similarity * 100)}% overlap | ${domains} | ${tools})\n  ${f.recommendation}`;
		})
		.join("\n");
}
