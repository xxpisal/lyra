import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCompilerContextPack, formatCompilerContextPack, parseTscDiagnostics } from "../src/compiler-context.ts";
import { proposeSingleMutation, runMutationCheck } from "../src/mutation-check.ts";
import { runSpeculativeBestOfN, type SpeculativeCandidateResult, selectBestCandidate } from "../src/speculative.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("compiler & graph context pack", () => {
	it("parses tsc diagnostics and builds a 1-turn context pack with callers, tests, and errors", async () => {
		const root = makeTempDir("lyra-compiler-ctx-");
		mkdirSync(join(root, "src"), { recursive: true });
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(join(root, "src", "math.ts"), "export function add(a: number, b: number) { return a + b; }\n");
		writeFileSync(join(root, "src", "app.ts"), 'import { add } from "./math.ts";\nexport const x = add(1, 2);\n');
		writeFileSync(join(root, "test", "math.test.ts"), 'import { add } from "../src/math.ts";\nadd(1, 2);\n');

		const fakeTsc = [
			"src/math.ts(1,44): error TS2322: Type 'string' is not assignable to type 'number'.",
			"src/app.ts(2,22): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
			"src/unrelated.ts(9,1): error TS2304: Cannot find name 'foo'.",
		].join("\n");

		expect(parseTscDiagnostics(fakeTsc, root)).toHaveLength(3);

		const pack = await buildCompilerContextPack(root, "src/math.ts", { runTsc: () => fakeTsc });
		expect(pack.importers).toEqual(["src/app.ts", "test/math.test.ts"]);
		expect(pack.relatedTests).toEqual(["test/math.test.ts"]);
		expect(pack.diagnostics.map((d) => d.file)).toEqual(["src/math.ts", "src/app.ts"]);

		const formatted = formatCompilerContextPack(pack);
		expect(formatted).toContain("Compiler context for src/math.ts:");
		expect(formatted).toContain("[TS2322]");
		expect(formatted).not.toContain("unrelated.ts");
	});
});

describe("speculative Best-of-N deterministic selection", () => {
	it("prefers passing + mutation-verified + smallest clean diff and cleans up discarded candidates", async () => {
		const candidates: SpeculativeCandidateResult[] = [
			{
				candidateId: "cand-failed",
				workspacePath: "/tmp/ws-1",
				checksPassed: false,
				diffLines: 5,
				changedFiles: 1,
				costUsd: 0.01,
				evidence: ["vitest: exit 1"],
			},
			{
				candidateId: "cand-large",
				workspacePath: "/tmp/ws-2",
				checksPassed: true,
				mutationPassed: true,
				diffLines: 80,
				changedFiles: 3,
				costUsd: 0.05,
				evidence: ["vitest: exit 0"],
			},
			{
				candidateId: "cand-clean",
				workspacePath: "/tmp/ws-3",
				checksPassed: true,
				mutationPassed: true,
				diffLines: 18,
				changedFiles: 1,
				costUsd: 0.02,
				evidence: ["vitest: exit 0"],
			},
		];

		const cleaned: string[] = [];
		const selection = await runSpeculativeBestOfN({
			candidateIds: candidates.map((c) => c.candidateId),
			runCandidate: async (id) => candidates.find((c) => c.candidateId === id)!,
			cleanupDiscarded: (c) => {
				cleaned.push(c.candidateId);
			},
		});

		expect(selection.kind).toBe("selected");
		if (selection.kind === "selected") {
			expect(selection.winner.candidateId).toBe("cand-clean");
			expect(cleaned.sort()).toEqual(["cand-failed", "cand-large"]);
		}

		const none = selectBestCandidate([candidates[0]]);
		expect(none.kind).toBe("none_passed");
	});
});

describe("lightweight deterministic mutation check", () => {
	it("flips an operator, verifies tests catch the mutation, and always restores the original file", async () => {
		const dir = makeTempDir("lyra-mutation-");
		const file = join(dir, "guard.ts");
		const original = [
			"// comment with ===",
			"export function isAllowed(x: number) {",
			"  return x === 42;",
			"}",
		].join("\n");
		writeFileSync(file, original, "utf8");

		const proposed = proposeSingleMutation(original);
		expect(proposed?.line).toBe(3);
		expect(proposed?.mutated).toBe("return x !== 42;");

		// Strong test suite fails when mutated -> mutation killed
		const killed = await runMutationCheck(file, async () => {
			const current = readFileSync(file, "utf8");
			return { ok: current.includes("x === 42") };
		});
		expect(killed.kind).toBe("killed");
		expect(readFileSync(file, "utf8")).toBe(original);

		// Weak test suite still passes -> mutation survived
		const survived = await runMutationCheck(
			file,
			vi.fn(async () => ({ ok: true })),
		);
		expect(survived.kind).toBe("survived");
		expect(readFileSync(file, "utf8")).toBe(original);
	});
});
