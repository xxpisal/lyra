// From repo root: node packages/super-harness/scripts/benchmark-extension.ts [--write-baseline FILE | --check FILE]
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, release, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const repeats = 200;
const samples = 5;

export const environment = {
	fixture: "extension-v1",
	node: process.version,
	platform: process.platform,
	release: release(),
	arch: process.arch,
	cpu: cpus()[0].model,
	samples,
	repeats,
};

// Allowed median increases in percent. Timing is noisier than RSS; prompt sizes are deterministic.
const allowances = {
	readyMs: 25,
	readyCpuMs: 25,
	readyGcMiB: 10,
	promptGcMiB: 10,
	defaultEstTokens: 5,
	adaptiveEstTokens: 5,
	default_repeatUs: 35,
	adaptive_repeatUs: 35,
	delegationMs: 35,
};
const targets = { readyMs: 300, readyGcMiB: 160, defaultEstTokens: 1200 };
type Metrics = Record<string, number>;

async function main(args: string[]) {
	const [mode, file] = args;
	assert(
		!args.length || (args.length === 2 && file && (mode === "--write-baseline" || mode === "--check")),
		"Usage: benchmark-extension.ts [--write-baseline FILE | --check FILE]",
	);
	const baseline = mode === "--check" ? readBaseline(JSON.parse(readFileSync(file, "utf8"))) : undefined;
	const { node, platform, release, arch, cpu } = environment;
	console.log(node, platform, release, arch, cpu, { samples, repeats });
	const median = mode ? await measureWithIdleProbe() : measure();
	console.log("median", JSON.stringify(median));
	if (!mode) return;
	for (const [key, target] of Object.entries(targets)) {
		console.log("proposed target (advisory)", key, { measured: median[key], target, met: median[key] <= target });
	}
	if (!baseline) {
		writeFileSync(file, `${JSON.stringify({ environment, median }, null, 2)}\n`, { flag: "wx" });
		console.log("wrote baseline", file);
		return;
	}
	for (const row of compare(baseline, median)) {
		console.log(row.regression ? "regression" : "pass", JSON.stringify(row));
		if (row.regression) process.exitCode = 1;
	}
}

export function readBaseline(input: unknown): Metrics {
	assert(input && typeof input === "object" && "environment" in input && "median" in input, "Invalid baseline");
	assert.deepEqual(input.environment, environment, "Incompatible benchmark environment or fixture");
	assert(input.median && typeof input.median === "object", "Missing baseline medians");
	const median: Metrics = {};
	for (const [key, value] of Object.entries(input.median)) median[key] = metric(key, value);
	for (const key of Object.keys(allowances)) assert(median[key] > 0, `Missing or zero baseline: ${key}`);
	return median;
}

export function compare(baseline: Metrics, median: Metrics) {
	return Object.entries(allowances).map(([key, allowedPercent]) => {
		const limit = (baseline[key] * (100 + allowedPercent)) / 100;
		const measured = metric(key, median[key]);
		return { key, baseline: baseline[key], measured, allowedPercent, limit, regression: measured > limit };
	});
}

function metric(key: string, value: unknown): number {
	assert(typeof value === "number" && Number.isFinite(value) && value >= 0, `Invalid metric: ${key}`);
	return value;
}

// Keep the driver free of extension imports. Each child has an empty home and no inherited secrets.
function setup(home: string) {
	const agentDir = join(home, "agent");
	mkdirSync(agentDir);
	fixture(join(home, "project"));
	return {
		cwd: import.meta.dirname,
		env: { HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PATH: "/usr/bin:/bin" },
		timeout: 30000,
		encoding: "utf8" as const,
	};
}

const childArgs = ["--conditions=source", "--expose-gc", "benchmark-extension-sample.ts", String(repeats)];

// Observe a separate loaded process while the five samples run. No sleep or polling; never gate on this single window.
async function measureWithIdleProbe() {
	const home = mkdtempSync(join(tmpdir(), "lyra-idle-"));
	try {
		const probe = promisify(execFile)(process.execPath, [...childArgs, "--idle"], {
			...setup(home),
			timeout: 180000,
		});
		try {
			const { stdout } = probe.child;
			assert(stdout);
			await Promise.race([once(stdout, "data"), probe.then(() => assert.fail("Idle probe exited early"))]);
			return measure();
		} finally {
			probe.child.stdin?.end();
			const { stdout } = await probe;
			console.log("idle (advisory)", stdout.trim());
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

function measure() {
	const runs: Record<string, number>[] = [];
	for (let i = 0; i < samples; i++) {
		const home = mkdtempSync(join(tmpdir(), "lyra-extension-"));
		try {
			const output = execFileSync(process.execPath, childArgs, setup(home));
			const parsed: Record<string, unknown> = JSON.parse(output);
			const run: Record<string, number> = {};
			for (const [key, value] of Object.entries(parsed)) {
				run[key] = metric(key, value);
			}
			console.log(JSON.stringify(run));
			runs.push(run);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}
	const median: Record<string, number> = {};
	for (const key of Object.keys(runs[0])) {
		median[key] = runs.map((run) => metric(key, run[key])).sort((a, b) => a - b)[Math.floor(samples / 2)];
	}
	return median;
}

// test/focused-context.test.ts, extended to a multi-feature project.
function fixture(cwd: string) {
	const features = ["gallery", "calendar", "timeline", "profile", "search", "library", "albums", "preferences"].map(
		(id) => ({
			id,
			name: id,
			entryFiles: [`src/${id}.ts`],
			userPath: `/${id}`,
			proofCriteria: `renders ${id}`,
		}),
	);
	const decisions = features.map(({ id, entryFiles }) => ({
		id,
		title: "Layout",
		decision: `Use grid ${id.length}`,
		rationale: "consistent spacing",
		files: entryFiles,
		expectedPain: "low",
		recordedAt: "2026-01-01",
	}));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi/feature-map.json"), JSON.stringify(features));
	writeFileSync(join(cwd, ".pi/decisions.json"), JSON.stringify({ decisions }));
}

if (import.meta.main) await main(process.argv.slice(2));
