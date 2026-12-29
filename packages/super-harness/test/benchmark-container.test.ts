// Fake Docker and both CLI binaries; no daemon, provider or candidate code is invoked.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContainerCleanupError, type ContainerConfig, runContainer } from "../src/benchmark/container.ts";

const config: ContainerConfig = {
	image: `sha256:${"a".repeat(64)}`,
	network: "proxy-only",
	provider: "proxy",
	model: "vendor/model",
	thinking: "medium",
};
const networkId = "b".repeat(64);
const task = {
	id: "fixture",
	prompt: "Fix `demo` $(false). Run visible tests with test.",
	files: { "a.js": "starter" },
};
let root: string;
let controller: AbortController;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fake-docker-"));
	controller = new AbortController();
	vi.stubEnv("PATH", root);
	vi.stubEnv("PROVIDER_TOKEN", "never-forward");
	for (const arm of ["pi", "lyra"]) {
		await writeFile(
			join(root, arm),
			`#!${process.execPath}
const fs = require('node:fs');
if (fs.readFileSync('a.js', 'utf8') !== 'starter') process.exit(1);
fs.appendFileSync(__dirname + '/cli', JSON.stringify(['${arm}', ...process.argv.slice(2)]) + '\\n');
fs.writeFileSync('a.js', 'changed');
fs.writeFileSync('extra', 'not returned');
console.log('not JSON');`,
			{ mode: 0o700 },
		);
	}
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function fakeDocker(run: string, inspect = `proxy-only true ${networkId}`, extra = "") {
	await writeFile(
		join(root, "docker"),
		`#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.PROVIDER_TOKEN || !process.env.DOCKER_CONFIG) process.exit(2);
fs.appendFileSync(__dirname + '/calls', JSON.stringify(args) + '\\n');
if (args[0] === 'network') console.log(${JSON.stringify(inspect)});
${extra}
if (args[0] === 'run') {
${run}
}`,
		{ mode: 0o700 },
	);
}

async function calls(file = "calls"): Promise<string[][]> {
	return (await readFile(join(root, file), "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

const bootstrapRunner = `
const cwd = fs.mkdtempSync(__dirname + '/trial-');
const source = args.at(-1).replace('/usr/local/bin/lyra-bench-claude', __dirname + '/adapter');
const child = require('node:child_process').spawnSync(process.execPath, ['-e', source], {
  cwd, input: fs.readFileSync(0), stdio: ['pipe', 'inherit', 'inherit']
});
process.exit(child.status ?? 1);`;

describe("full CLI container trials", () => {
	it("drives the fixed bootstrap with identical CLI arguments in fresh workspaces", async () => {
		await fakeDocker(bootstrapRunner);
		for (const arm of ["pi", "lyra"] as const) {
			await expect(runContainer(config, arm, task, controller.signal)).resolves.toEqual({
				kind: "ok",
				files: { "a.js": "changed" },
			});
		}
		const [inspect, first, , second] = await calls();
		expect(inspect).toEqual(["network", "inspect", "--format", "{{.Name}} {{.Internal}} {{.Id}}", config.network]);
		expect(first).toEqual(
			expect.arrayContaining([
				"run",
				"--rm",
				"--pull=never",
				"--user=10001:10001",
				"--read-only",
				"--cap-drop=ALL",
				"--security-opt=no-new-privileges",
				"--pids-limit=128",
				"--cpus=1",
				"--memory=1g",
				"--entrypoint=node",
				config.image,
			]),
		);
		expect(first[first.indexOf("--network") + 1]).toBe(networkId);
		expect(first[first.indexOf("--name") + 1]).not.toBe(second[second.indexOf("--name") + 1]);
		expect(first.filter((arg) => arg === "--tmpfs")).toHaveLength(3);
		expect(first.filter((arg) => /^(-v|--volume|--mount|--env)/.test(arg))).toEqual(["--env=HOME=/home/trial"]);
		const args = [
			"--mode",
			"text",
			"-p",
			"--no-session",
			"--provider",
			config.provider,
			"--model",
			config.model,
			"--thinking",
			config.thinking,
			"Fix `demo` $(false).",
		];
		expect(await calls("cli")).toEqual([
			["pi", ...args],
			["lyra", ...args],
		]);
	});

	it("passes only JSON on stdin to the fixed Claude Code adapter and ignores its stdout", async () => {
		await writeFile(
			join(root, "adapter"),
			`#!${process.execPath}
const fs = require('node:fs');
if (process.argv.length !== 2 || fs.readFileSync('a.js', 'utf8') !== 'starter') process.exit(1);
fs.writeFileSync(__dirname + '/input', fs.readFileSync(0));
fs.writeFileSync('a.js', 'changed');
console.log(JSON.stringify({ cost: 0, sampledMaxMiB: 123 }));`,
			{ mode: 0o700 },
		);
		await fakeDocker(bootstrapRunner);
		await expect(runContainer(config, "claude", task, controller.signal)).resolves.toEqual({
			kind: "ok",
			files: { "a.js": "changed" },
		});
		expect(JSON.parse(await readFile(join(root, "input"), "utf8"))).toEqual({
			provider: config.provider,
			model: config.model,
			thinking: config.thinking,
			prompt: "Fix `demo` $(false).",
		});
	});

	it("observes memory via a separate daemon stats request scoped to the trial", async () => {
		await fakeDocker(
			`
const watcher = fs.watch(__dirname, (_, file) => {
  if (file !== 'sampled') return;
  watcher.close();
  console.log(JSON.stringify({ kind: 'ok', files: { 'a.js': 'changed' } }));
});
setTimeout(() => process.exit(1), 4000).unref();`,
			undefined,
			`
if (args[0] === 'stats') {
  if (fs.existsSync(__dirname + '/first')) fs.writeFileSync(__dirname + '/sampled', '');
  fs.writeFileSync(__dirname + '/first', '');
  console.log('0.5GiB / 1GiB');
}`,
		);
		await expect(runContainer(config, "claude", task, controller.signal)).resolves.toMatchObject({
			sampledMaxMiB: 512,
		});
		const [, run, stats] = await calls();
		expect(stats).toEqual(["stats", "--no-stream", "--format", "{{.MemUsage}}", run[run.indexOf("--name") + 1]]);
	});

	it("rejects mutable images, network options, path traversal and pre-cancellation before spawn", async () => {
		await fakeDocker("process.exit(1)");
		for (const change of [{ image: "local:latest" }, { network: "--help" }]) {
			await expect(runContainer({ ...config, ...change }, "pi", task, controller.signal)).rejects.toThrow();
		}
		await expect(runContainer(config, "pi", { ...task, files: { "../a": "" } }, controller.signal)).rejects.toThrow();
		controller.abort();
		await expect(runContainer(config, "pi", task, controller.signal)).rejects.toThrow();
		await expect(calls()).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.each([`proxy-only false ${networkId}`, `other true ${networkId}`, "true"])(
		"fails closed on inspect output %s",
		async (inspect) => {
			await fakeDocker("process.exit(1)", inspect);
			await expect(runContainer(config, "pi", task, controller.signal)).rejects.toThrow(/internal/);
			expect(await calls()).toHaveLength(1);
		},
	);

	it.each([
		"process.exit(1)",
		"console.log('bad')",
		"console.log(JSON.stringify({kind:'failed',reason:'CLI exited nonzero'}))",
		"console.log(JSON.stringify({kind:'ok',files:{'a.js':'changed'},sampledMaxMiB:50}))",
		"console.log('{}')",
		"console.log(JSON.stringify({'a.js':1}))",
		"console.log(JSON.stringify({'a.js':'',extra:''}))",
		"console.log(JSON.stringify({'a.js':'x'.repeat(4097)}))",
		"console.log(' '.repeat(600000) + JSON.stringify({'a.js':''}))",
	])("rejects failed or invalid output: %s", async (run) => {
		await fakeDocker(run);
		await expect(runContainer(config, "pi", task, controller.signal)).rejects.toThrow();
	});

	it("reports deleted or oversized fixture files as invalid trial output instead of throwing", async () => {
		await fakeDocker(bootstrapRunner);
		await writeFile(join(root, "pi"), `#!${process.execPath}\nrequire('node:fs').unlinkSync('a.js');`, {
			mode: 0o700,
		});
		await expect(runContainer(config, "pi", task, controller.signal)).resolves.toEqual({
			kind: "invalid",
			reason: "invalid file",
		});
		await writeFile(
			join(root, "lyra"),
			`#!${process.execPath}\nrequire('node:fs').writeFileSync('a.js', 'x'.repeat(4097));`,
			{ mode: 0o700 },
		);
		await expect(runContainer(config, "lyra", task, controller.signal)).resolves.toEqual({
			kind: "invalid",
			reason: "oversized file",
		});
	});

	it.each([
		["pi", 1],
		["lyra", 42],
	] as const)("stops and cleans up on ambiguous %s exit %i", async (arm, code) => {
		await fakeDocker(bootstrapRunner);
		await writeFile(join(root, arm), `#!${process.execPath}\nprocess.exit(${code})`);
		await expect(runContainer(config, arm, task, controller.signal)).rejects.toThrow(/exited nonzero/);
		const [, run, cleanup] = await calls();
		expect(cleanup).toEqual(["rm", "--force", run[run.indexOf("--name") + 1]]);
	});

	it.each([
		["process.kill(process.pid, 'SIGKILL')", "CLI crashed"],
		["setInterval(() => {}, 1000)", "CLI timeout"],
	])("confirms cleanup after %s", async (source, reason) => {
		await fakeDocker(
			reason === "CLI timeout"
				? bootstrapRunner.replace("args.at(-1)", "args.at(-1).replace('115000', '200')")
				: bootstrapRunner,
		);
		await writeFile(join(root, "pi"), `#!${process.execPath}\n${source}`);
		await expect(runContainer(config, "pi", task, controller.signal)).resolves.toMatchObject({
			kind: "failed",
			reason,
		});
		const commands = await calls();
		const run = commands[1];
		expect(commands.at(-1)).toEqual(["rm", "--force", run[run.indexOf("--name") + 1]]);
	});

	it("stops on missing binaries, configuration errors and adapter refusals", async () => {
		await fakeDocker(bootstrapRunner);
		await rm(join(root, "pi"));
		await writeFile(join(root, "lyra"), `#!${process.execPath}\nprocess.exit(78)`);
		await writeFile(join(root, "adapter"), `#!${process.execPath}\nprocess.exit(1)`, { mode: 0o700 });
		for (const arm of ["pi", "lyra", "claude"] as const) {
			await expect(runContainer(config, arm, task, controller.signal)).rejects.toThrow(/unsupported/);
		}
	});

	it("never returns a CLI failure if removal cannot be confirmed", async () => {
		await fakeDocker(
			"console.log(JSON.stringify({kind:'failed',reason:'CLI crashed'}))",
			undefined,
			"if (['rm','ps'].includes(args[0])) process.exit(1);",
		);
		await expect(runContainer(config, "pi", task, controller.signal)).rejects.toBeInstanceOf(ContainerCleanupError);
	});

	it.each(["cancel", "timeout"])(
		"kills the attached client and removes only its own container on %s",
		async (reason) => {
			await fakeDocker("setInterval(() => {}, 1000)");
			const deadline = new AbortController();
			vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
			const result = runContainer(config, "lyra", task, controller.signal);
			await vi.waitFor(async () => expect(await calls()).toHaveLength(2));
			(reason === "cancel" ? controller : deadline).abort(new Error(reason));
			await expect(result).rejects.toThrow(reason);
			const [, run, cleanup] = await calls();
			expect(cleanup).toEqual(["rm", "--force", run[run.indexOf("--name") + 1]]);
		},
	);

	it("surfaces ContainerCleanupError when forced removal fails and container presence cannot be cleared", async () => {
		await fakeDocker(
			"setInterval(() => {}, 1000)",
			`proxy-only true ${networkId}`,
			`if (args[0] === 'rm') process.exit(1);\nif (args[0] === 'ps') console.log('still-running-id');`,
		);
		const result = runContainer(config, "lyra", task, controller.signal);
		await vi.waitFor(async () => expect(await calls()).toHaveLength(2));
		controller.abort(new Error("cancel"));
		await expect(result).rejects.toBeInstanceOf(ContainerCleanupError);
	});

	it("rethrows the original error when rm fails because the container is already gone", async () => {
		await fakeDocker(
			"process.exit(1)",
			`proxy-only true ${networkId}`,
			`if (args[0] === 'rm') process.exit(1);\nif (args[0] === 'ps') console.log('');`,
		);
		await expect(runContainer(config, "pi", task, controller.signal)).rejects.toThrow("Docker run failed");
	});
});
