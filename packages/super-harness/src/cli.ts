#!/usr/bin/env node
import { main } from "@earendil-works/pi-coding-agent";
import { createSuperHarnessExtension } from "./extension.ts";
import { rewriteFactoryCliArgs } from "./factory.ts";
import { LYRA_VERSION } from "./header.ts";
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

await main(cliArgs, {
	extensionFactories: [
		{
			name: "lyra",
			factory: createSuperHarnessExtension(),
		},
	],
});
