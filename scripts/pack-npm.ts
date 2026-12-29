#!/usr/bin/env node

// Assemble a standalone @pisal.inc/lyra npm package from the local workspace build.
// The published tarball vendors compiled Lyra packages so install never fetches
// upstream @earendil-works/* from the registry.
//
// Usage: node scripts/pack-npm.ts [--out <dir>] [--skip-build]

import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { execNpmSync } from "./npm-command.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const superHarnessDir = join(repoRoot, "packages", "super-harness");

// Direct Lyra CLI deps plus the workspace packages those packages import at runtime.
const vendoredPackages = [
	{ name: "@earendil-works/pi-agent-core", dir: "packages/agent", extras: ["README.md"] },
	{ name: "@earendil-works/pi-ai", dir: "packages/ai", extras: ["README.md"] },
	{ name: "@earendil-works/pi-codemode", dir: "packages/codemode", extras: ["README.md"] },
	{
		name: "@earendil-works/pi-coding-agent",
		dir: "packages/coding-agent",
		extras: ["docs", "examples", "schemas", "containerization.md", "CHANGELOG.md", "README.md"],
	},
	{
		name: "@earendil-works/pi-mcp",
		dir: "packages/mcp",
		extras: ["README.md", "CHANGELOG.md", "THIRD_PARTY_NOTICES"],
	},
	{
		name: "@earendil-works/pi-schema",
		dir: "packages/schema",
		extras: ["README.md", "CHANGELOG.md", "THIRD_PARTY_NOTICES"],
	},
	{ name: "@earendil-works/pi-telemetry", dir: "packages/telemetry", extras: ["README.md"] },
	{ name: "@earendil-works/pi-tui", dir: "packages/tui", extras: ["native", "README.md"] },
];

interface PackageManifest {
	name: string;
	version: string;
	author?: string;
	engines?: Record<string, string>;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	scripts?: Record<string, string>;
	prepublishOnly?: string;
}

function readManifest(path: string): PackageManifest {
	return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path: string, value: PackageManifest) {
	writeFileSync(path, `${JSON.stringify(value, null, "\t")}\n`);
}

function isWorkspacePackage(name: string) {
	return name.startsWith("@earendil-works/");
}

function collectThirdPartyDependencies(manifests: PackageManifest[]) {
	const dependencies: Record<string, string> = {};
	for (const manifest of manifests) {
		for (const section of ["dependencies", "optionalDependencies"] as const) {
			for (const [name, version] of Object.entries(manifest[section] ?? {})) {
				if (isWorkspacePackage(name)) continue;
				if (dependencies[name] && dependencies[name] !== version) {
					throw new Error(`Conflicting versions for ${name}: ${dependencies[name]} vs ${version}`);
				}
				dependencies[name] = version;
			}
		}
	}
	return Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)));
}

function rewriteVendoredManifest(manifest: PackageManifest) {
	const rewritten = { ...manifest };
	delete rewritten.devDependencies;
	delete rewritten.scripts;
	delete rewritten.prepublishOnly;
	if (rewritten.dependencies) {
		rewritten.dependencies = Object.fromEntries(
			Object.entries(rewritten.dependencies).filter(([name]) => !isWorkspacePackage(name)),
		);
		if (Object.keys(rewritten.dependencies).length === 0) delete rewritten.dependencies;
	}
	if (rewritten.optionalDependencies) {
		rewritten.optionalDependencies = Object.fromEntries(
			Object.entries(rewritten.optionalDependencies).filter(([name]) => !isWorkspacePackage(name)),
		);
		if (Object.keys(rewritten.optionalDependencies).length === 0) delete rewritten.optionalDependencies;
	}
	return rewritten;
}

function copyIfPresent(source: string, destination: string) {
	if (!existsSync(source)) return;
	cpSync(source, destination, { recursive: true });
}

function assemblePackage(outDir: string) {
	const superHarnessManifest = readManifest(join(superHarnessDir, "package.json"));
	const cliPath = join(superHarnessDir, "dist", "cli.js");
	if (!existsSync(cliPath)) {
		throw new Error("packages/super-harness/dist/cli.js is missing. Run npm run build first.");
	}

	rmSync(outDir, { force: true, recursive: true });
	mkdirSync(join(outDir, "dist"), { recursive: true });
	cpSync(join(superHarnessDir, "dist"), join(outDir, "dist"), { recursive: true });
	chmodSync(join(outDir, "dist", "cli.js"), 0o755);
	// npm renders the README without the repository's .github/assets directory.
	const readme = readFileSync(join(repoRoot, "README.md"), "utf8").replaceAll(
		'src=".github/assets/',
		'src="https://raw.githubusercontent.com/xxpisal/lyra/main/.github/assets/',
	);
	writeFileSync(join(outDir, "README.md"), readme);
	copyIfPresent(join(repoRoot, "LICENSE"), join(outDir, "LICENSE"));

	const vendoredManifests = [superHarnessManifest];

	for (const pkg of vendoredPackages) {
		const sourceDir = join(repoRoot, pkg.dir);
		const manifestPath = join(sourceDir, "package.json");
		const distDir = join(sourceDir, "dist");
		if (!existsSync(distDir)) {
			throw new Error(`${pkg.dir}/dist is missing. Run npm run build first.`);
		}
		const manifest = readManifest(manifestPath);
		if (manifest.name !== pkg.name) {
			throw new Error(`Expected ${pkg.name} in ${pkg.dir}/package.json`);
		}
		vendoredManifests.push(manifest);

		// npm pack drops a top-level node_modules folder. Nested under dist/, the
		// same layout is packed, and Node resolves @earendil-works/* from dist/cli.js
		// via dist/node_modules. Each vendored package keeps its own root so assets
		// loaded relative to package.json still resolve after a global install.
		const targetDir = join(outDir, "dist", "node_modules", ...pkg.name.split("/"));
		mkdirSync(targetDir, { recursive: true });
		cpSync(distDir, join(targetDir, "dist"), { recursive: true });
		for (const extra of pkg.extras) {
			copyIfPresent(join(sourceDir, extra), join(targetDir, extra));
		}
		writeJson(join(targetDir, "package.json"), rewriteVendoredManifest(manifest));
	}

	const vendoredRoot = join(outDir, "dist", "node_modules", "@earendil-works");
	if (!existsSync(join(vendoredRoot, "pi-ai", "dist", "providers", "data", ".manifest.json"))) {
		throw new Error("Vendored pi-ai is missing dist/providers/data. Run npm run build first.");
	}
	if (!existsSync(join(vendoredRoot, "pi-coding-agent", "dist", "modes", "interactive", "theme"))) {
		throw new Error("Vendored pi-coding-agent is missing theme assets. Run npm run build first.");
	}
	if (
		!existsSync(join(vendoredRoot, "pi-tui", "native", "linux", "prebuilds", "linux-x64", "linux-platform-x11.node"))
	) {
		throw new Error("Vendored pi-tui is missing native prebuilds.");
	}

	const publishedManifest = {
		name: "@pisal.inc/lyra",
		version: superHarnessManifest.version,
		description: "Lyra super harness: a coding agent that routes work to specialized sub-harnesses",
		type: "module",
		bin: {
			lyra: "dist/cli.js",
		},
		main: "./dist/index.js",
		files: ["dist", "README.md", "LICENSE"],
		keywords: ["lyra", "pi", "agent", "coding-agent", "harness"],
		author: superHarnessManifest.author,
		repository: {
			type: "git",
			url: "git+https://github.com/xxpisal/lyra.git",
		},
		license: "MIT",
		engines: superHarnessManifest.engines,
		publishConfig: {
			access: "public",
		},
		dependencies: collectThirdPartyDependencies(vendoredManifests),
		overrides: {
			protobufjs: "7.6.6",
		},
	};
	writeJson(join(outDir, "package.json"), publishedManifest);
	return publishedManifest;
}

const { values } = parseArgs({
	options: {
		out: { type: "string" },
		"skip-build": { type: "boolean", default: false },
		help: { type: "boolean", default: false },
	},
});

if (values.help) {
	console.log(`Usage: node scripts/pack-npm.ts [--out <dir>] [--skip-build]

Builds the workspace (unless --skip-build) and writes a standalone
@pisal.inc/lyra package directory. Default output: .artifacts/lyra-npm
`);
	process.exit(0);
}

const outDir = resolve(values.out ?? join(repoRoot, ".artifacts", "lyra-npm"));
if (!values["skip-build"]) {
	execNpmSync(["run", "build"], { cwd: repoRoot, stdio: "inherit" });
}

const manifest = assemblePackage(outDir);
console.log(`Assembled ${manifest.name}@${manifest.version} in ${outDir}`);
console.log("Pack with:");
console.log(`  npm pack --ignore-scripts --pack-destination . ${outDir}`);
