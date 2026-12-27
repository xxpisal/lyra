import {
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { arr, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { CODING_CHECKS, CODING_SUITE } from "./coding-evaluation.ts";
import { EVALUATION_IDS, EVALUATION_SUITE, type EvaluationRun } from "./evaluation.ts";

const LIMIT = 30;
const MAX_BYTES = 128 * 1024;
const identifier = str({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:-]*$", maxLength: 128 });
const history = compile(
	obj({
		runs: arr(
			obj({
				suite: identifier,
				model: opt(
					obj({
						provider: identifier,
						id: str({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*$", maxLength: 256 }),
					}),
				),
				timestamp: str({ format: "date-time", maxLength: 40 }),
				failed: arr(identifier, { uniqueItems: true, maxItems: 256 }),
			}),
			{ maxItems: LIMIT },
		),
	}),
	{ formats },
);

export class EvaluationStoreError extends Error {}

function validate(value: unknown): EvaluationRun[] {
	if (!history.check(value)) throw new EvaluationStoreError("Invalid evaluation history.");
	for (const { suite, failed, model } of value.runs) {
		if ((suite === CODING_SUITE && !model) || (model && !/^coding-v\d+$/.test(suite))) {
			throw new EvaluationStoreError("Invalid evaluation model.");
		}
		if (
			(suite === EVALUATION_SUITE && failed.some((id) => !EVALUATION_IDS.includes(id))) ||
			(suite === CODING_SUITE && failed.some((id) => !CODING_CHECKS.some((check) => check.id === id)))
		) {
			throw new EvaluationStoreError("Unknown evaluation case.");
		}
	}
	return value.runs;
}

function directory(cwd: string): string {
	const dir = join(cwd, ".pi");
	const stat = lstatSync(dir, { throwIfNoEntry: false });
	if (stat && !stat.isDirectory())
		throw new EvaluationStoreError("Expected a real .pi directory, not a symlink or file.");
	return dir;
}

/** Read project evaluations in insertion order, oldest first. */
export function loadEvaluations(cwd: string): EvaluationRun[] {
	try {
		const path = join(directory(cwd), "evaluations.json");
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat) return [];
		if (!stat.isFile())
			throw new EvaluationStoreError("Expected a regular evaluations.json file, not a symlink or directory.");
		if (stat.size > MAX_BYTES) throw new EvaluationStoreError("Evaluation history is too large.");
		return validate(JSON.parse(readFileSync(path, "utf8")));
	} catch (error) {
		if (error instanceof EvaluationStoreError) throw error;
		throw new EvaluationStoreError("Cannot read .pi/evaluations.json; check permissions and JSON syntax.");
	}
}

const busy = "Evaluation history busy; retry or remove .pi/evaluations.json.lock if stale.";

/** Catch known storage problems before spending tokens, without locking across a model call. */
export function checkCodingHistory(cwd: string, { provider, id }: { provider: string; id: string }): void {
	loadEvaluations(cwd);
	validate({
		runs: [{ suite: CODING_SUITE, timestamp: new Date().toISOString(), model: { provider, id }, failed: [] }],
	});
	if (lstatSync(join(directory(cwd), "evaluations.json.lock"), { throwIfNoEntry: false })) {
		throw new EvaluationStoreError(busy);
	}
}

/** Atomically append one result and return the latest 30 evaluations. */
export function saveEvaluation(cwd: string, run: EvaluationRun): EvaluationRun[] {
	try {
		const dir = directory(cwd);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const path = join(dir, "evaluations.json");
		// The exclusive temporary file also locks the entire read-modify-write operation.
		const lock = `${path}.lock`;
		const fd = openSync(lock, "wx", 0o600);
		try {
			const runs = writeHistory(fd, cwd, run);
			renameSync(lock, path);
			return runs;
		} catch (error) {
			unlinkSync(lock);
			throw error;
		}
	} catch (error) {
		if (error instanceof EvaluationStoreError) throw error;
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			throw new EvaluationStoreError(busy);
		}
		throw new EvaluationStoreError("Cannot save .pi/evaluations.json; check permissions.");
	}
}

function writeHistory(fd: number, cwd: string, { suite, timestamp, failed, model }: EvaluationRun): EvaluationRun[] {
	try {
		const previous = loadEvaluations(cwd).slice(1 - LIMIT);
		const entry: EvaluationRun = { suite, timestamp, failed };
		if (model) entry.model = { provider: model.provider, id: model.id };
		const runs = validate({ runs: [...previous, entry] });
		const data = `${JSON.stringify({ runs })}\n`;
		if (Buffer.byteLength(data) > MAX_BYTES) throw new EvaluationStoreError("Evaluation history is too large.");
		writeFileSync(fd, data);
		return runs;
	} finally {
		closeSync(fd);
	}
}
