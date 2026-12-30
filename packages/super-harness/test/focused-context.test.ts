import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DefaultResourceLoader,
	type ExtensionCommandContext,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { formatBehaviorSpecForPrompt } from "../src/behavior-spec.ts";
import { createSuperHarnessExtension } from "../src/extension.ts";
import { focusProjectContext } from "../src/focused-context.ts";
import { BUILTIN_SUB_HARNESSES } from "../src/presets.ts";
import { promptFile } from "../src/prompt-file.ts";
import { HarnessRegistry } from "../src/registry.ts";
import { createEmptyUsage } from "../src/runner.ts";

const features = ["gallery", "calendar"].map((id) => ({
	id,
	name: id,
	entryFiles: [`src/${id}.ts`],
	userPath: `/${id}`,
	proofCriteria: `renders ${id}`,
}));
const decisions = features.map(({ id, entryFiles }) => ({
	id,
	title: "Layout",
	decision: `Use grid ${id.length}`,
	rationale: "consistent spacing",
	files: entryFiles,
	expectedPain: "low" as const,
	recordedAt: "2026-01-01",
}));
const project = { features, decisions };

it("leaves uncertain, risky, routed and compound lookups intact", () => {
	for (const prompt of [
		"Where is it?",
		"List features",
		"Explain gallery and calendar",
		"Show gallery via research",
		"Use coding: find gallery",
		"Explain gallery security",
		"Refactor gallery",
	]) {
		expect(focusProjectContext(prompt, project)).toBe(project);
	}
	for (const id of ["auth", "migration", "production", "persistent data", "APIs", "schemas"]) {
		const risky = { features: [{ ...features[0], id }], decisions };
		expect(focusProjectContext(`Explain ${id}`, risky)).toBe(risky);
		expect(focusProjectContext("Explain gallery", risky)).toBe(risky);
	}
});

it("keeps file-linked decisions, high-pain choices and learned conventions", () => {
	const learned = { ...decisions[1], rationale: "Saved via /learn for future Lyra sessions." };
	const important = { ...decisions[1], expectedPain: "high" as const };
	expect(
		focusProjectContext("Read src/gallery.ts", { features, decisions: [...decisions, learned, important] }),
	).toEqual({
		features: [features[0]],
		decisions: [decisions[0], learned, important],
	});
});

async function setup() {
	const cwd = mkdtempSync(join(tmpdir(), "lyra-focus-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	const registry = new HarnessRegistry({ cwd, agentDir: cwd });
	const sendUserMessage = vi.fn();
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		noThemes: true,
		noPromptTemplates: true,
		extensionFactories: [
			(pi) => createSuperHarnessExtension({ registry, agentDir: cwd })({ ...pi, sendUserMessage }),
		],
	});
	await loader.reload();
	const { extensions, errors, runtime } = loader.getExtensions();
	runtime.getActiveTools = () => ["invoke_harness"];
	expect(errors).toEqual([]);
	const extension = extensions[0];
	const notify = vi.fn();
	const abort = vi.fn();
	const ctx = {
		cwd,
		abort,
		sessionManager: SessionManager.inMemory(cwd),
		hasUI: true,
		isIdle: () => true,
		getContextUsage: () => undefined,
		ui: { notify, setStatus: vi.fn(), setTitle: vi.fn(), confirm: async () => true },
	} as unknown as ExtensionCommandContext;
	const run = (name: string, args = "") => extension.commands.get(name)!.handler(args, ctx);
	async function emit(type: string, fields = {}, systemPrompt = "<skills>keep me</skills>") {
		for (const handler of extension.handlers.get(type) ?? []) {
			const result = (await handler({ type, ...fields, systemPrompt }, ctx)) as
				| { systemPrompt?: string }
				| undefined;
			systemPrompt = result?.systemPrompt ?? systemPrompt;
		}
		return systemPrompt;
	}
	onTestFinished(async () => {
		await emit("session_shutdown", { reason: "quit" });
	});
	return { cwd, emit, run, notify, abort, registry, sendUserMessage };
}

it("keeps the eight-feature default prompt below 1200 estimated tokens without filtering project context", async () => {
	const { cwd, emit } = await setup();
	const ids = ["gallery", "calendar", "timeline", "profile", "search", "library", "albums", "preferences"];
	const map = ids.map((id) => ({
		id,
		name: id,
		entryFiles: [`src/${id}.ts`],
		userPath: `/${id}`,
		proofCriteria: `renders ${id}`,
	}));
	const history = map.map(({ id, entryFiles }) => ({
		...decisions[0],
		id,
		files: entryFiles,
		decision: `Use grid ${id.length}`,
	}));
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi/feature-map.json"), JSON.stringify(map));
	writeFileSync(join(cwd, ".pi/decisions.json"), JSON.stringify({ decisions: history }));
	const lookup = () => emit("before_agent_start", { messageType: "user", prompt: "Where is gallery implemented?" });
	const full = await lookup();
	expect(Math.ceil(Buffer.byteLength(full) / 4)).toBeLessThan(1200);
	for (const feature of map) expect(full).toContain(feature.proofCriteria);
	for (const entry of history)
		expect(full).toContain(`${entry.id}|low|Layout|${entry.decision}|${entry.rationale}|${entry.files[0]}`);
	writeFileSync(
		join(cwd, ".pi/feature-map.json"),
		JSON.stringify([{ ...map[0], name: "Gallery view", verifyCommand: "check | report" }]),
	);
	const updated = await lookup();
	expect(updated).toContain("Gallery view");
	expect(updated).toContain("check | report");
});

it("reads unchanged prompt files once and refreshes on replacement even with identical size and mtime", () => {
	const cwd = mkdtempSync(join(tmpdir(), "lyra-input-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	const path = join(cwd, "input");
	const read = vi.fn((root: string) => readFileSync(join(root, "input"), "utf8"));
	const load = promptFile("input", read);
	writeFileSync(path, "first");
	utimesSync(path, 1000, 1000);
	expect(load(cwd)).toBe("first");
	expect(load(cwd)).toBe("first");
	expect(read).toHaveBeenCalledOnce();
	writeFileSync(`${path}.new`, "other");
	utimesSync(`${path}.new`, 1000, 1000);
	expect(statSync(`${path}.new`).mtimeMs).toBe(statSync(path).mtimeMs);
	renameSync(`${path}.new`, path);
	expect(load(cwd)).toBe("other");
	rmSync(path);
	expect(load(cwd)).toBeUndefined();
});

it("focuses only automatic adaptive user lookups after the stable policy and skills prefix", async () => {
	const { cwd, emit, run } = await setup();
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "feature-map.json"), JSON.stringify(features));
	writeFileSync(join(cwd, ".pi", "decisions.json"), JSON.stringify({ decisions }));
	const lookup = (prompt = "Where is gallery implemented?") =>
		emit("before_agent_start", { messageType: "user", prompt });
	const full = await lookup();
	expect(full).toContain("renders calendar");
	await run("performance", "adaptive on");
	const focused = await lookup();
	expect(focused).toContain("renders gallery");
	expect(focused).not.toContain("src/calendar.ts");
	// Measure the actual hook output, including the catalog and any adaptive advice, not just static prose.
	for (const text of [full, focused]) expect(Buffer.byteLength(text)).toBeLessThan(5000);
	const prefix = focused.split("### Project Feature Map")[0];
	expect(full.startsWith(prefix)).toBe(true);
	expect(prefix).toContain("Operating Protocol");
	expect(prefix).toContain(formatBehaviorSpecForPrompt());
	expect(prefix).toContain("<skills>keep me</skills>");
	expect(prefix).toContain("Do not invoke agy.");
	for (const { id } of BUILTIN_SUB_HARNESSES) expect(prefix).toContain(`- \`${id}\``);
	for (const gate of ["qualityGate", "permissionGate", "inputFirewall", "tokenBudget", "contextPolicy"]) {
		expect(prefix).toContain(gate);
	}
	const calendar = await lookup("Explain calendar");
	expect(calendar.startsWith(prefix)).toBe(true);
	expect(calendar).not.toContain("renders gallery");
	expect(await lookup()).toBe(focused);
	expect(await emit("before_agent_start", { messageType: "custom", message: {} })).toContain("renders calendar");
	await run("harness", "research");
	const pinned = await lookup();
	expect(pinned).toContain("Pinned Sub-Harness");
	expect(pinned).toContain("renders calendar");
});

it("refreshes the catalog, session policy and user context without stripping embedded tags", async () => {
	const { emit, registry, run } = await setup();
	const lookup = (context: string) =>
		emit(
			"before_agent_start",
			{ messageType: "user", prompt: "Explain gallery" },
			`You are a coding assistant running inside pi, with local policies.\n<tools>Local tools</tools>\n<rules>Local rules</rules>\n<docs>Local docs</docs>\n${context}`,
		);
	const context = "<project_context><rules>Keep this</rules></project_context>\n<skills>use me</skills>";
	const compact = await emit(
		"before_agent_start",
		{ messageType: "user", prompt: "Explain gallery" },
		[
			"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
			"<tools>\n(none)\n\nAdditional tools may be available.\n</tools>",
			"<rules>\n- Be concise in your responses\n- Show file paths clearly when working with files\n</rules>",
			context,
		].join("\n\n"),
	);
	expect(compact).toContain(context);
	expect(compact).not.toContain("Additional tools may be available.");
	expect(compact).not.toContain("Be concise in your responses");
	const original = await lookup(context);
	expect(original).toContain(context);
	expect(original).toContain("<tools>Local tools</tools>\n<rules>Local rules</rules>\n<docs>Local docs</docs>");
	expect(original.indexOf("Do not invoke agy.")).toBeLessThan(original.indexOf(context));
	const override = {
		id: "research",
		name: "Local specialist",
		description: "Inspect gallery traces",
		domains: ["rendering"],
		systemPrompt: "Private specialist instructions",
		tools: { kind: "allowlist", tools: ["read"] },
		permissionGate: { kind: "ask_first" },
		model: "example/model",
	};
	expect(registry.registerEphemeral(override).kind).toBe("ok");
	await run("parallel", "2");
	const changed = await lookup("<skills>new skill</skills>\n<cwd>/work</cwd>");
	expect(changed).toContain(override.description);
	expect(changed).toContain("gate: ask_first");
	expect(changed).toContain("model: example/model");
	expect(changed).not.toContain(override.systemPrompt);
	expect(changed).toContain("Session specialist concurrency limit: 2");
	expect(changed).toContain("<skills>new skill</skills>\n<cwd>/work</cwd>");
	expect(changed).not.toContain("Keep this");
	expect(registry.remove(override.id).kind).toBe("removed");
	await run("parallel", "on");
	expect(await lookup(context)).toBe(original);
});

it("reuses the catalog until registration, promotion or disk reload changes it", async () => {
	const { registry } = await setup();
	const list = vi.spyOn(registry, "list");
	const original = registry.formatCatalogForPrompt();
	expect(registry.formatCatalogForPrompt()).toBe(original);
	expect(list).toHaveBeenCalledOnce();
	const spec = {
		id: "local-docs",
		name: "Docs",
		description: "Read documentation",
		domains: ["docs"],
		systemPrompt: "Inspect docs.",
		tools: { kind: "preset", preset: "readonly" },
	};
	expect(registry.registerEphemeral(spec).kind).toBe("ok");
	expect(registry.formatCatalogForPrompt()).toContain("Docs, ephemeral");
	expect(registry.promote(spec.id, "user").kind).toBe("promoted");
	expect(registry.formatCatalogForPrompt()).toContain("Docs, user");
	rmSync(join(registry.getUserHarnessesDir(), `${spec.id}.json`));
	registry.reload();
	expect(registry.formatCatalogForPrompt()).toBe(original);
});

it("reloads proof, decisions and verification commands when the same workspace changes", async () => {
	const { cwd, emit, run } = await setup();
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	await run("performance", "adaptive on");
	const lookup = () => emit("before_agent_start", { messageType: "user", prompt: "Explain gallery" });
	expect(await lookup()).not.toContain("### Auto-Detected Verification Commands");
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { check: "tsc" } }));
	writeFileSync(join(cwd, ".pi", "feature-map.json"), JSON.stringify(features));
	writeFileSync(join(cwd, ".pi", "decisions.json"), JSON.stringify({ decisions }));
	const populated = await lookup();
	expect(populated).toContain("npm run check");
	expect(populated).toContain("renders gallery");
	expect(populated).toContain(decisions[0].decision);
	writeFileSync(join(cwd, "pnpm-lock.yaml"), "");
	writeFileSync(
		join(cwd, ".pi", "feature-map.json"),
		JSON.stringify([{ ...features[0], proofCriteria: "fresh proof" }]),
	);
	rmSync(join(cwd, ".pi", "decisions.json"));
	const refreshed = await lookup();
	expect(refreshed).toContain("pnpm check");
	expect(refreshed).not.toContain("npm run check");
	expect(refreshed).toContain("fresh proof");
	expect(refreshed).not.toContain("renders gallery");
	expect(refreshed).not.toContain(decisions[0].decision);
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { build: "tsc" } }));
	writeFileSync(join(cwd, "pyproject.toml"), "[tool.ruff]");
	const changed = await lookup();
	expect(changed).toContain("pnpm build");
	expect(changed).not.toContain("pnpm check");
	expect(changed).toContain("ruff check .");
	writeFileSync(join(cwd, "pyproject.toml"), "[tool.mypy]");
	rmSync(join(cwd, "package.json"));
	const python = await lookup();
	expect(python).not.toContain("pnpm build");
	expect(python).not.toContain("ruff check .");
	expect(python).toContain("mypy .");
});

it("counts routing opportunities only on adaptive automatic user turns", async () => {
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const { cwd, emit, run, notify, sendUserMessage } = await setup();
	vi.stubEnv("LYRA_LEDGER_PATH", join(cwd, "ledger.jsonl"));
	const lookup = () => emit("before_agent_start", { messageType: "user", prompt: "Explain gallery" });
	await lookup();
	await run("performance", "adaptive on");
	await emit("before_agent_start", { messageType: "custom", message: {} });
	await run("harness", "research");
	await lookup();
	await run("agy", "only");
	const only = await lookup();
	expect(only).toContain("Only AGY can execute specialist work");
	expect(only).not.toContain("Adaptive advice:");
	await run("agy", "off");
	await run("factory", "Inspect gallery");
	expect(sendUserMessage).toHaveBeenCalledOnce();
	expect(await lookup()).not.toContain("Adaptive advice:");
	await emit("agent_settled");
	await run("performance");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("routing-advice: opportunities 0"), "info");
	expect(await lookup()).toContain("Adaptive advice:");
	await run("performance");
	expect(notify).toHaveBeenLastCalledWith(
		expect.stringContaining("routing-advice: opportunities 1, firings 1"),
		"info",
	);
});

it("reports live independent allowances and clamps overspend without changing the hard stop", async () => {
	const { emit, run, notify, abort } = await setup();
	await run("budget", "off");
	await run("budget", "tokens 200");
	await run("performance");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Session spend: $0.0000 / unlimited"), "info");
	await run("budget", "2");
	const turn = () =>
		emit("turn_end", {
			message: { role: "assistant", usage: { ...createEmptyUsage(), totalTokens: 120, cost: { total: 0.25 } } },
		});
	await turn();
	expect(abort).not.toHaveBeenCalled();
	await run("performance");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("80 remaining"), "info");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("$1.7500 remaining"), "info");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Coding reminders"), "info");
	await turn();
	expect(abort).toHaveBeenCalledOnce();
	await run("budget");
	expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("240 / 200 (0 remaining)"), "info");
});
