// Shared contract for paired engineering trials.
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface BenchmarkTask {
	id: string;
	prompt: string;
	files: Record<string, string>;
}

export interface Workspace {
	tools: ToolDefinition[];
	grade(signal?: AbortSignal): Promise<{ passed: boolean; regression: boolean }>;
}

export type Arm = "pi" | "lyra";

export interface Trial {
	arm: Arm;
	task: string;
	status: "passed" | "failed" | "limit" | "error";
	regression: boolean;
	tokens: number;
	cost: number;
	elapsedMs: number;
	requests: number;
	delegations: number;
}

export type BenchmarkSuite = "engineering-v1" | "engineering-50-v1";

export interface BenchmarkRun {
	suite: BenchmarkSuite;
	model: string;
	thinking: string;
	date: string;
	trials: Trial[];
}
