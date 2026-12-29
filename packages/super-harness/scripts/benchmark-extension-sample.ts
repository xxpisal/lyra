// One isolated run launched by benchmark-extension.ts with --conditions=source --expose-gc.
import assert from "node:assert/strict";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	type BeforeAgentStartEventResult,
	DefaultResourceLoader,
	type ExtensionCommandContext,
	ModelRuntime,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createSuperHarnessExtension } from "../src/extension.ts";
import { runSubHarness } from "../src/runner.ts";
import type { SubHarnessSpec } from "../src/types.ts";

function cpuMs(start?: NodeJS.CpuUsage): number {
	const { user, system } = process.cpuUsage(start);
	return (user + system) / 1000;
}

function rssMiB(): number {
	assert(global.gc);
	global.gc();
	global.gc();
	return process.memoryUsage.rss() / 1048576;
}

const importedMs = performance.now();
const repeats = Number(process.argv[2]);
assert(Number.isSafeInteger(repeats) && repeats > 0);
assert(process.env.HOME);
const cwd = join(process.env.HOME, "project");
const agentDir = process.env.PI_CODING_AGENT_DIR;
assert(agentDir);
process.chdir(cwd);
const loader = new DefaultResourceLoader({
	cwd,
	agentDir,
	settingsManager: SettingsManager.inMemory(),
	noExtensions: true,
	noSkills: true,
	noThemes: true,
	noPromptTemplates: true,
	extensionFactories: [createSuperHarnessExtension({ cwd, agentDir })],
});
await loader.reload();
const { extensions, errors } = loader.getExtensions();
assert.deepEqual(errors, []);
const [extension] = extensions;
const handlers = extension.handlers.get("before_agent_start") ?? [];
assert.ok(handlers.length);
const readyMs = performance.now();
const metrics: Record<string, number> = {
	importedMs,
	registrationMs: readyMs - importedMs,
	readyMs,
	readyCpuMs: cpuMs(),
	readyGcMiB: rssMiB(),
};
const faux = fauxProvider({ provider: "offline" });
const model = faux.getModel();
const ctx = {
	cwd,
	model,
	mode: "print",
	ui: { notify() {}, setTitle() {}, setStatus() {} },
	getContextUsage: () => undefined,
};
async function lookup(prompt: string): Promise<string> {
	let systemPrompt = "<skills>keep me</skills>";
	for (const handler of handlers) {
		// Pi erases the return type when storing handlers by event name.
		const result = (await handler({ type: "before_agent_start", messageType: "user", prompt, systemPrompt }, ctx)) as
			| BeforeAgentStartEventResult
			| undefined;
		systemPrompt = result?.systemPrompt ?? systemPrompt;
	}
	return systemPrompt;
}
if (process.argv[3] === "--idle") {
	process.stdin.resume();
	const end = new Promise<void>((resolve) => process.stdin.once("end", resolve));
	const start = performance.now();
	const cpu = process.cpuUsage();
	process.stdout.write("ready ");
	await end;
	const idleCpuMs = cpuMs(cpu);
	const idleWallMs = performance.now() - start;
	console.log(JSON.stringify({ idleCpuMs, idleWallMs, idleCpuPercent: (100 * idleCpuMs) / idleWallMs }));
	await shutdown();
} else {
	await benchmark(agentDir);
}

async function shutdown() {
	for (const handler of extension.handlers.get("session_shutdown") ?? [])
		await handler({ type: "session_shutdown", reason: "quit" }, ctx);
}

async function benchmark(agentDir: string) {
	for (const mode of ["default", "adaptive"]) {
		if (mode === "adaptive") {
			const command = extension.commands.get("performance");
			assert(command);
			// The fixture supplies only the context hooks used by this command.
			await command.handler("adaptive on", ctx as unknown as ExtensionCommandContext);
		}
		const prompt = "Where is gallery implemented?";
		const first = await lookup(prompt);
		const second = await lookup("Explain calendar");
		assert.match(first, /renders gallery/);
		assert.match(second, /renders calendar/);
		assert.equal(first.includes("renders calendar"), mode === "default");
		assert.equal(second.includes("renders gallery"), mode === "default");
		const a = Buffer.from(first);
		const b = Buffer.from(second);
		let prefix = 0;
		while (prefix < a.length && a[prefix] === b[prefix]) prefix++;
		for (const [key, bytes] of Object.entries({ gallery: a.length, calendar: b.length, prefix })) {
			metrics[`${mode}_${key}Bytes`] = bytes;
			metrics[`${mode}_${key}EstTokens`] = Math.ceil(bytes / 4);
		}
		// Gate the larger complete prompt, not its shared prefix.
		metrics[`${mode}EstTokens`] = Math.ceil(Math.max(a.length, b.length) / 4);
		for (let i = 0; i < 20; i++) await lookup(prompt);
		const cpu = process.cpuUsage();
		const start = performance.now();
		let last: string | undefined;
		for (let i = 0; i < repeats; i++) last = await lookup(prompt);
		metrics[`${mode}_repeatUs`] = ((performance.now() - start) * 1000) / repeats;
		metrics[`${mode}_repeatCpuUs`] = (cpuMs(cpu) * 1000) / repeats;
		assert.equal(last, first);
	}
	metrics.promptGcMiB = rssMiB();
	// As in test/extension.test.ts, only the in-process faux provider can answer.
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		api: faux.api,
		apiKey: "fake",
		models: [model],
		streamSimple: (m, context, options) => faux.provider.streamSimple(m, context, options),
	});
	const spec: SubHarnessSpec = {
		id: "research",
		name: "Research",
		description: "",
		domains: [],
		systemPrompt: "",
		tier: "fast",
		tools: { kind: "preset", preset: "readonly" },
		source: { kind: "builtin" },
	};
	faux.setResponses([fauxAssistantMessage("done")]);
	const cpu = process.cpuUsage();
	const start = performance.now();
	const result = await runSubHarness(spec, "List the files", { cwd, agentDir, modelRuntime, defaultModel: model });
	metrics.delegationMs = performance.now() - start;
	metrics.delegationCpuMs = cpuMs(cpu);
	assert.equal(result.kind, "completed");
	assert.equal(result.output, "done");
	await shutdown();
	metrics.peakMiB = process.resourceUsage().maxRSS / 1024;
	metrics.totalCpuMs = cpuMs();
	console.log(
		JSON.stringify(metrics, (_, value) => (typeof value === "number" ? Math.round(value * 1000) / 1000 : value)),
	);
}
