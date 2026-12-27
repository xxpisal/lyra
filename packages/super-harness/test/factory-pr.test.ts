import { describe, expect, it } from "vitest";
import { type CommandResult, factoryIssueBranch, parseFactoryIssueArgs, runFactoryIssuePr } from "../src/factory-pr.ts";

function result(code: number, stdout = "", stderr = ""): CommandResult {
	return { code, stdout, stderr };
}

describe("ticket-to-PR factory runner", () => {
	it("names the issue branch factory/issue-<num>", () => {
		expect(factoryIssueBranch(12)).toBe("factory/issue-12");
		expect(parseFactoryIssueArgs(["factory", "--issue", "12", "--dry-run"])).toEqual({
			issue: 12,
			dryRun: true,
			noVerifyGate: false,
			passthrough: [],
		});
	});

	it("dry-run reads the issue and never creates a branch, pushes, or opens a PR", () => {
		const calls: string[] = [];
		const logs: string[] = [];
		const code = runFactoryIssuePr({
			issue: 7,
			dryRun: true,
			cwd: "/tmp/project",
			log: (message) => logs.push(message),
			error: (message) => logs.push(message),
			run: (command, args) => {
				calls.push([command, ...args].join(" "));
				if (command === "git" && args[0] === "status") return result(0, "");
				if (command === "gh" && args[0] === "issue") {
					return result(0, JSON.stringify({ title: "Add cache", body: "Use an LRU." }));
				}
				return result(1, "", "unexpected command");
			},
			runFactory: () => {
				calls.push("factory");
				return 0;
			},
		});
		expect(code).toBe(0);
		expect(logs.join("\n")).toContain("factory/issue-7");
		expect(logs.join("\n")).toMatch(/dry run/i);
		expect(calls).toEqual(["git status --porcelain", "gh issue view 7 --json title,body"]);
	});

	it("does not push or open a PR when factory verification fails", () => {
		const calls: string[] = [];
		const code = runFactoryIssuePr({
			issue: 9,
			dryRun: false,
			cwd: "/tmp/project",
			log: () => {},
			error: () => {},
			run: (command, args) => {
				calls.push([command, ...args].join(" "));
				if (command === "git" && args[0] === "status") return result(0, "");
				if (command === "gh" && args[0] === "issue") {
					return result(0, JSON.stringify({ title: "Broken test", body: "Fix it." }));
				}
				if (command === "git" && args[0] === "rev-parse") return result(1, "", "missing");
				if (command === "git" && args[0] === "checkout") return result(0, "");
				return result(1, "", "unexpected command");
			},
			runFactory: () => 1,
		});
		expect(code).toBe(1);
		expect(calls.some((call) => call.startsWith("git push"))).toBe(false);
		expect(calls.some((call) => call.startsWith("gh pr create"))).toBe(false);
		expect(calls).toContain("git checkout -b factory/issue-9");
	});

	it("commits, pushes, and opens a PR with Closes #<num> after a passing factory run", () => {
		const calls: string[] = [];
		let dirty = false;
		const code = runFactoryIssuePr({
			issue: 4,
			dryRun: false,
			cwd: "/tmp/project",
			log: () => {},
			error: () => {},
			run: (command, args) => {
				calls.push([command, ...args].join(" "));
				if (command === "git" && args[0] === "status") return result(0, dirty ? " M src/a.ts\n" : "");
				if (command === "gh" && args[0] === "issue") {
					return result(0, JSON.stringify({ title: "Add cache", body: "Use an LRU." }));
				}
				if (command === "git" && args[0] === "rev-parse") return result(1, "", "missing");
				if (command === "git" && args[0] === "checkout") return result(0, "");
				if (command === "git" && (args[0] === "add" || args[0] === "commit" || args[0] === "push")) {
					return result(0, "");
				}
				if (command === "gh" && args[0] === "pr") return result(0, "https://example.test/pr/1\n");
				return result(1, "", "unexpected command");
			},
			runFactory: () => {
				dirty = true;
				return 0;
			},
		});
		expect(code).toBe(0);
		expect(calls).toContain("git checkout -b factory/issue-4");
		expect(calls).toContain("git push -u origin factory/issue-4");
		expect(calls.some((call) => call.includes("Closes #4"))).toBe(true);
	});
});
