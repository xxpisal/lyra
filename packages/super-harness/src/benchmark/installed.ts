// Compare installed CLIs without treating unmetered container runs as replay history.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ContainerConfig, claudeAdapter, type InstalledArm, runContainer } from "./container.ts";
import { createWorkspace, tasksForSuite } from "./tasks.ts";
import type { BenchmarkSuite } from "./types.ts";

const labels = { pi: "Pi", lyra: "Lyra", claude: "Claude Code" };

/** Confirm the operator's billing and isolation setup before starting any CLI. */
export async function compareInstalled(
	ctx: ExtensionContext,
	selection: Pick<ContainerConfig, "provider" | "model" | "thinking">,
	signal: AbortSignal,
	suite: BenchmarkSuite,
	uncapped: () => boolean,
	lineup: "pair" | "trio",
): Promise<void> {
	const tasks = tasksForSuite(suite);
	const image = process.env.LYRA_BENCH_IMAGE;
	const network = process.env.LYRA_BENCH_NETWORK;
	if (!image || !/^sha256:[a-f0-9]{64}$/.test(image)) {
		throw new Error("Set LYRA_BENCH_IMAGE to an immutable local sha256:<digest> image ID with the selected CLIs.");
	}
	if (
		!network ||
		!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(network) ||
		["bridge", "host", "none", "default"].includes(network)
	) {
		throw new Error(
			"Set LYRA_BENCH_NETWORK to a named internal Docker network with a credential-free provider proxy.",
		);
	}
	const config: ContainerConfig = { image, network, ...selection };
	const label = `${config.provider}/${config.model} (thinking: ${config.thinking})`;
	const arms: InstalledArm[] = lineup === "trio" ? ["pi", "lyra", "claude"] : ["pi", "lyra"];
	const names = arms.map((arm) => labels[arm]);
	const confirmed = await ctx.ui.confirm(
		`Run paid installed ${names.join(" vs ")} CLI benchmark?`,
		[
			`${suite}: ${tasks.length} ${lineup === "trio" ? "three-way" : "paired"} tasks, ${tasks.length * arms.length} Docker runs using ${label}.`,
			`Confirm ${image} has the selected CLIs and no embedded credentials. No host credentials are passed.`,
			...(lineup === "trio"
				? [
						`Confirm ${claudeAdapter} runs installed Claude Code with the same provider, model, thinking and proxy limits or fails closed. Adapter behavior is not verified.`,
					]
				: []),
			`Confirm ${network} is a dedicated internal Docker network exposing only a credential-free provider proxy with EXTERNAL billing limits (no unrelated peers or host services).`,
			"Any nonzero CLI or adapter exit stops the benchmark. Timeouts and signal crashes count as failed trials and runs continue.",
			"Usage and cost unknown. No session accounting or replay history. /benchmark cancel stops further runs, not existing charges.",
		].join("\n"),
		{ signal },
	);
	if (!confirmed || signal.aborted) return;

	const totals = arms.map((arm) => ({ arm, passed: 0, regressions: 0, elapsed: 0, samples: 0, maxMiB: 0, cell: "" }));
	const rows = [`Task | ${names.join(" | ")} (container elapsed, excluding grading)`];
	const row = (id: string) => `${id} | ${totals.map((total) => total.cell || "not completed").join(" | ")}`;
	for (const [index, task] of tasks.entries()) {
		for (const total of totals) total.cell = "";
		try {
			// Rotate the first CLI while keeping the report columns stable. Try the adapter first on opt-in.
			const first = (index + (lineup === "trio" ? 2 : 0)) % totals.length;
			for (const total of [...totals.slice(first), ...totals.slice(0, first)]) {
				signal.throwIfAborted();
				if (!uncapped()) throw new Error("Installed CLI cannot enforce a finite session budget.");
				const start = performance.now();
				const outcome = await runContainer(config, total.arm, task, signal);
				const elapsed = performance.now() - start;
				signal.throwIfAborted();
				total.elapsed += elapsed;
				if (outcome.sampledMaxMiB !== undefined) {
					total.samples++;
					total.maxMiB = Math.max(total.maxMiB, outcome.sampledMaxMiB);
				}
				if (outcome.kind !== "ok") {
					total.cell = `failed (${outcome.reason}), ${Math.round(elapsed)} ms`;
					continue;
				}
				const workspace = createWorkspace(task);
				const write = workspace.tools.find((tool) => tool.name === "write")!;
				// Fixture tools use no agent services; never expose the live session to grading.
				const toolContext = {} as Parameters<typeof write.execute>[4];
				for (const [path, content] of Object.entries(outcome.files)) {
					await write.execute("installed", { path, content }, signal, undefined, toolContext);
				}
				const { passed, regression } = await workspace.grade(signal);
				if (passed) total.passed++;
				if (regression) total.regressions++;
				total.cell = `${passed ? "passed" : "failed"}${regression ? " (regression)" : ""}, ${Math.round(elapsed)} ms`;
			}
			signal.throwIfAborted();
		} catch (error) {
			const completed = index * arms.length + totals.filter((total) => total.cell).length;
			ctx.ui.notify(
				[
					`Partial installed CLI comparison | ${suite} | ${label} | ${image}`,
					`${completed}/${tasks.length * arms.length} trials completed. Prior usage and spend unknown. Not saved to replay history.`,
					...rows,
					row(task.id),
				].join("\n"),
				"warning",
			);
			throw error;
		}
		rows.push(row(task.id));
	}
	const summaries = totals.map((total) => {
		const memory = total.samples
			? `${total.maxMiB.toFixed(1)} MiB (${total.samples}/${tasks.length} trials sampled)`
			: "unavailable";
		return `${labels[total.arm]}: ${total.passed}/${tasks.length} passed, ${total.regressions} regressions, ${Math.round(total.elapsed)} ms, Docker sampled max memory: ${memory}`;
	});
	ctx.ui.notify(
		[
			`Installed CLI comparison | ${suite} | ${label} | ${image}`,
			"Token usage and cost unknown. Peak RSS unavailable. Not saved to replay history.",
			...summaries,
			...rows,
		].join("\n"),
		"info",
	);
}
