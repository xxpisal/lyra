import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import type { FeatureMapEntry } from "./types.ts";

const FEATURE_MAP_ENTRY_SCHEMA = obj({
	id: str({ minLength: 1, maxLength: 64 }),
	name: str({ minLength: 1, maxLength: 120 }),
	userPath: str({ minLength: 1, maxLength: 300 }),
	entryFiles: arr(str({ minLength: 1 })),
	verifyCommand: opt(str({ minLength: 1 })),
	proofCriteria: str({ minLength: 1, maxLength: 500 }),
});

const FEATURE_MAP_SCHEMA = arr(FEATURE_MAP_ENTRY_SCHEMA);
const featureMapValidator = compile(FEATURE_MAP_SCHEMA);

export interface LoadFeatureMapResult {
	path: string;
	features: FeatureMapEntry[];
	errors: string[];
}

/**
 * Load a project's user-facing feature map from `<cwd>/.pi/feature-map.json`.
 * Gives the user and agents shared vocabulary for what features exist, how to reach them, and what proves they work.
 */
export function loadFeatureMap(cwd = process.cwd()): LoadFeatureMapResult {
	const filePath = join(resolve(cwd), ".pi", "feature-map.json");
	if (!existsSync(filePath)) {
		return { path: filePath, features: [], errors: [] };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf-8"));
	} catch (error) {
		return {
			path: filePath,
			features: [],
			errors: [`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`],
		};
	}

	const schemaErrors = featureMapValidator.errors(parsed);
	if (schemaErrors.length > 0) {
		return {
			path: filePath,
			features: [],
			errors: schemaErrors.map((err) => `${filePath}${err.path || ""}: ${err.message}`),
		};
	}

	return {
		path: filePath,
		features: parsed as FeatureMapEntry[],
		errors: [],
	};
}

/** Format a loaded feature map into a concise section for prompts and `/features` output. */
export function formatFeatureMapForPrompt(features: readonly FeatureMapEntry[]): string {
	if (features.length === 0) return "";
	return features
		.map((f) => {
			const verify = f.verifyCommand ? ` | verify: \`${f.verifyCommand}\`` : "";
			return `- \`${f.id}\` (${f.name}): user path "${f.userPath}" | files: ${f.entryFiles.join(", ")}${verify} | proof: ${f.proofCriteria}`;
		})
		.join("\n");
}
