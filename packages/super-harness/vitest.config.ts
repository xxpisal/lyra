import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig, { workspaceSourcePaths } from "../../vitest.base.ts";

const schemaIndex = fileURLToPath(new URL("../schema/src/index.ts", import.meta.url));
const bareBuiltinAliases = builtinModules
	.filter((mod) => !mod.startsWith("node:"))
	.map((mod) => ({ find: new RegExp(`^${mod}$`), replacement: `node:${mod}` }));

export default mergeConfig(
	baseConfig,
	defineConfig({
		test: {
			include: ["test/**/*.test.ts"],
			testTimeout: 30000,
			env: { PI_OFFLINE: "1" },
		},
		resolve: {
			alias: [
				{ find: /^@earendil-works\/pi-coding-agent$/, replacement: workspaceSourcePaths.codingAgentIndex },
				{ find: /^@earendil-works\/pi-schema$/, replacement: schemaIndex },
				...bareBuiltinAliases,
			],
		},
	}),
);
