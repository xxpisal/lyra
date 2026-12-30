#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { main } from "@earendil-works/pi-coding-agent";
import { withLyraCommandMenu } from "./command-menu.ts";
import { createSuperHarnessExtension } from "./extension.ts";
import { isVerifyGateDisabled, rewriteFactoryCliArgs } from "./factory.ts";
import { parseFactoryIssueArgs, runFactoryIssuePr } from "./factory-pr.ts";
import { applyNightshiftDockerCliArg, createDockerNightshiftSandbox } from "./flow/docker-sandbox.ts";
import { applyNightshiftOsSandboxCliArg, createOsNightshiftSandbox } from "./flow/os-sandbox.ts";
import { LYRA_VERSION } from "./header.ts";
import { applyMonthlyBudgetCliArg, monthlyFactoryCapMessage } from "./ledger.ts";
import { minimalMint } from "./minimal-mint.ts";
import { runLyraUpdate } from "./update.ts";

const TOOL_OVERRIDE_FLAGS = new Set(["--tools", "-t", "--no-tools", "-nt", "--no-builtin-tools", "-nbt"]);
let rawArgs = process.argv.slice(2);

if (rawArgs.includes("--version") || rawArgs.includes("-v")) {
	console.log(`lyra ${LYRA_VERSION}`);
	process.exit(0);
}

if (rawArgs[0] === "update" || rawArgs[0] === "upgrade") {
	const full = rawArgs.includes("--full");
	const outcome = runLyraUpdate({ full });
	if (outcome.kind === "error") {
		console.error(`Error: ${outcome.message}`);
		process.exit(1);
	}
	process.exit(0);
}

const monthlyBudgetCli = applyMonthlyBudgetCliArg(rawArgs);
if (monthlyBudgetCli.error) {
	console.error(monthlyBudgetCli.error);
	process.exit(1);
}
rawArgs = monthlyBudgetCli.args;

const nightshiftDockerCli = applyNightshiftDockerCliArg(rawArgs);
if (nightshiftDockerCli.error) {
	console.error(nightshiftDockerCli.error);
	process.exit(1);
}
const nightshiftOsCli = applyNightshiftOsSandboxCliArg(nightshiftDockerCli.args);
rawArgs = nightshiftOsCli.args;
const nightshiftSandbox = nightshiftDockerCli.image
	? createDockerNightshiftSandbox({ image: nightshiftDockerCli.image })
	: nightshiftOsCli.enabled
		? createOsNightshiftSandbox()
		: undefined;

if (rawArgs.includes("factory") && rawArgs.some((arg) => arg === "--issue" || arg.startsWith("--issue="))) {
	const issueRequest = parseFactoryIssueArgs(rawArgs);
	if (!issueRequest) {
		console.error("Usage: lyra factory --issue <number> [--dry-run] [--no-verify-gate]");
		process.exit(1);
	}
	if (issueRequest.noVerifyGate) process.env.LYRA_NO_VERIFY_GATE = "1";
	const cap = monthlyFactoryCapMessage();
	if (cap) {
		console.error(cap);
		process.exit(1);
	}
	const code = runFactoryIssuePr({
		issue: issueRequest.issue,
		dryRun: issueRequest.dryRun,
		cwd: process.cwd(),
		runFactory: (task) => {
			const childArgs = [
				...process.execArgv,
				process.argv[1],
				...issueRequest.passthrough,
				...(isVerifyGateDisabled() ? ["--no-verify-gate"] : []),
				"factory",
				task,
			];
			const child = spawnSync(process.execPath, childArgs, {
				cwd: process.cwd(),
				stdio: "inherit",
				env: { ...process.env, LYRA_FACTORY_ISSUE: String(issueRequest.issue) },
			});
			return child.status ?? 1;
		},
	});
	process.exit(code);
}

if (rawArgs.includes("--no-verify-gate")) {
	process.env.LYRA_NO_VERIFY_GATE = "1";
	rawArgs = rawArgs.filter((arg) => arg !== "--no-verify-gate");
}

const rewrittenFactoryArgs = rewriteFactoryCliArgs(rawArgs);
if (rawArgs.includes("factory") && !rewrittenFactoryArgs.includes("factory")) {
	if (!rewrittenFactoryArgs.some((arg) => arg.startsWith("/factory "))) {
		console.error("Usage: lyra factory <task>");
		process.exit(1);
	}
	rawArgs = rewrittenFactoryArgs;
}

const hasExplicitToolFlag = rawArgs.some((arg) => {
	const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
	return TOOL_OVERRIDE_FLAGS.has(flag);
});

const cliArgs = hasExplicitToolFlag
	? rawArgs
	: ["--no-builtin-tools", "--tools", "+read,+grep,+find,+ls,+edit,+write", ...rawArgs];

const themes = fileURLToPath(new URL("./themes/", import.meta.url));
await main(cliArgs.includes("--no-themes") ? cliArgs : ["--theme", themes, ...cliArgs], {
	assistantTheme: minimalMint,
	extensionFactories: [
		{
			name: "lyra",
			factory(pi) {
				pi.on("session_start", (_event, ctx) => {
					if (ctx.mode === "tui") ctx.ui.addAutocompleteProvider(withLyraCommandMenu);
				});
				return createSuperHarnessExtension({
					commandMenus: true,
					...(nightshiftSandbox ? { nightshiftSandbox } : {}),
				})(pi);
			},
		},
	],
});
