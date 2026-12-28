import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunCommandFn, runLyraUpdate } from "../src/update.ts";

describe("runLyraUpdate", () => {
	let repoDir: string;

	beforeEach(() => {
		repoDir = mkdtempSync(join(tmpdir(), "lyra-update-test-"));
		mkdirSync(join(repoDir, ".git"), { recursive: true });
		mkdirSync(join(repoDir, "packages", "super-harness"), { recursive: true });
		mkdirSync(join(repoDir, "packages", "ai", "src", "providers", "data"), { recursive: true });
		writeFileSync(
			join(repoDir, "packages", "super-harness", "package.json"),
			JSON.stringify({ version: "1.0.1" }),
			"utf-8",
		);
	});

	afterEach(() => {
		rmSync(repoDir, { recursive: true, force: true });
	});

	it("returns already_up_to_date when HEAD does not change", () => {
		const calls: string[] = [];
		const runCommand: RunCommandFn = (cmd, args) => {
			calls.push(`${cmd} ${args.join(" ")}`);
			if (args[0] === "rev-parse") return { status: 0, stdout: "aaa111\n", stderr: "" };
			if (args[0] === "pull") return { status: 0, stdout: "Already up to date.\n", stderr: "" };
			return { status: 0, stdout: "", stderr: "" };
		};

		const outcome = runLyraUpdate({ repoDir, runCommand, log: () => {} });
		expect(outcome).toEqual({ kind: "already_up_to_date", version: "1.0.1", repoDir });
		expect(calls).toEqual([
			"git rev-parse HEAD",
			"git diff --quiet HEAD -- package-lock.json",
			"git pull --ff-only",
			"git rev-parse HEAD",
		]);
	});

	it("skips npm install when only source files changed", () => {
		const calls: string[] = [];
		let revParseCount = 0;
		const runCommand: RunCommandFn = (cmd, args) => {
			calls.push(`${cmd} ${args.join(" ")}`);
			if (args[0] === "rev-parse") {
				revParseCount += 1;
				return { status: 0, stdout: revParseCount === 1 ? "aaa111\n" : "bbb222\n", stderr: "" };
			}
			if (args[0] === "pull") {
				writeFileSync(
					join(repoDir, "packages", "super-harness", "package.json"),
					JSON.stringify({ version: "1.0.2" }),
					"utf-8",
				);
				return { status: 0, stdout: "Updating aaa111..bbb222\n", stderr: "" };
			}
			if (args[0] === "diff") {
				return { status: 0, stdout: "packages/super-harness/src/cli.ts\n", stderr: "" };
			}
			return { status: 0, stdout: "", stderr: "" };
		};

		const outcome = runLyraUpdate({ repoDir, runCommand, log: () => {} });
		expect(outcome).toEqual({
			kind: "updated",
			fromVersion: "1.0.1",
			toVersion: "1.0.2",
			repoDir,
			installedDeps: false,
			hydratedModels: false,
		});
		expect(calls.some((c) => c.startsWith("npm "))).toBe(false);
	});

	it("runs npm install and model hydration when package-lock and catalog change", () => {
		const calls: string[] = [];
		let revParseCount = 0;
		const runCommand: RunCommandFn = (cmd, args) => {
			calls.push(`${cmd} ${args.join(" ")}`);
			if (args[0] === "rev-parse") {
				revParseCount += 1;
				return { status: 0, stdout: revParseCount === 1 ? "aaa111\n" : "ccc333\n", stderr: "" };
			}
			if (args[0] === "diff") {
				return { status: 0, stdout: "package-lock.json\npackages/ai/catalog/models.json\n", stderr: "" };
			}
			return { status: 0, stdout: "", stderr: "" };
		};

		const outcome = runLyraUpdate({ repoDir, runCommand, log: () => {} });
		expect(outcome.kind).toBe("updated");
		if (outcome.kind === "updated") {
			expect(outcome.installedDeps).toBe(true);
			expect(outcome.hydratedModels).toBe(true);
		}
		expect(calls).toContain("npm ci --ignore-scripts");
		expect(calls).toContain("npm --prefix packages/ai run hydrate-model-data");
	});

	it("restores a dirty package-lock.json before fast-forward", () => {
		const calls: string[] = [];
		let revParseCount = 0;
		const runCommand: RunCommandFn = (cmd, args) => {
			calls.push(`${cmd} ${args.join(" ")}`);
			if (args[0] === "rev-parse") {
				revParseCount += 1;
				return { status: 0, stdout: revParseCount === 1 ? "aaa111\n" : "bbb222\n", stderr: "" };
			}
			if (args[0] === "diff" && args[1] === "--quiet") return { status: 1, stdout: "", stderr: "" };
			if (args[0] === "diff") return { status: 0, stdout: "packages/super-harness/src/cli.ts\n", stderr: "" };
			return { status: 0, stdout: "", stderr: "" };
		};
		const logs: string[] = [];

		const outcome = runLyraUpdate({ repoDir, runCommand, log: (message) => logs.push(message) });
		expect(outcome.kind).toBe("updated");
		const restoreAt = calls.indexOf("git checkout HEAD -- package-lock.json");
		const pullAt = calls.indexOf("git pull --ff-only");
		expect(restoreAt).toBeGreaterThan(-1);
		expect(restoreAt).toBeLessThan(pullAt);
		expect(logs).toContain("Discarding local package-lock.json changes so the update can fast-forward.");
	});

	it("does not pull when restoring package-lock.json fails", () => {
		const calls: string[] = [];
		const runCommand: RunCommandFn = (cmd, args) => {
			calls.push(`${cmd} ${args.join(" ")}`);
			if (args[0] === "rev-parse") return { status: 0, stdout: "aaa111\n", stderr: "" };
			if (args[0] === "diff" && args[1] === "--quiet") return { status: 1, stdout: "", stderr: "" };
			if (args[0] === "checkout") return { status: 1, stdout: "", stderr: "checkout failed\n" };
			return { status: 0, stdout: "", stderr: "" };
		};

		const outcome = runLyraUpdate({ repoDir, runCommand, log: () => {} });
		expect(outcome).toEqual({
			kind: "error",
			message: "Failed to restore package-lock.json: checkout failed",
		});
		expect(calls.some((call) => call.startsWith("git pull"))).toBe(false);
	});
});
