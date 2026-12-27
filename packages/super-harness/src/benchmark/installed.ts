// Compare installed CLIs without treating unmetered container runs as replay history.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ContainerConfig, runContainer } from "./container.ts";
import { createWorkspace, tasks } from "./tasks.ts";
import type { Arm } from "./types.ts";

/** Confirm the operator's billing and isolation setup before starting either CLI. */
export async function compareInstalled(
	ctx: ExtensionContext,
	selection: Pick<ContainerConfig, "provider" | "model" | "thinking">,
	signal: AbortSignal,
): Promise<void> {
	const image = process.env.LYRA_BENCH_IMAGE;
	const network = process.env.LYRA_BENCH_NETWORK;
	if (!image || !/^sha256:[a-f0-9]{64}$/.test(image)) {
		throw new Error("Set LYRA_BENCH_IMAGE to an immutable local sha256:<digest> image ID with both installed CLIs.");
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
	const confirmed = await ctx.ui.confirm(
		"Run paid installed Pi vs Lyra CLI benchmark?",
		[
			`${tasks.length} paired tasks, ${tasks.length * 2} Docker runs using ${label}.`,
			`Confirm ${image} has both installed CLIs and no embedded credentials. No host credentials are passed.`,
			`Confirm ${network} is a dedicated internal Docker network exposing only a credential-free provider proxy with EXTERNAL billing limits (no unrelated peers or host services).`,
			"Usage and cost unknown. No session accounting or replay history. /benchmark cancel stops further runs, not existing charges.",
		].join("\n"),
		{ signal },
	);
	if (!confirmed || signal.aborted) return;

	const totals = {
		pi: { passed: 0, regressions: 0, elapsed: 0 },
		lyra: { passed: 0, regressions: 0, elapsed: 0 },
	};
	const rows = ["Task | Pi | Lyra (container elapsed, excluding grading)"];
	for (const [index, task] of tasks.entries()) {
		const order: Arm[] = index % 2 === 0 ? ["pi", "lyra"] : ["lyra", "pi"];
		const pair = { pi: "", lyra: "" };
		for (const arm of order) {
			signal.throwIfAborted();
			const start = performance.now();
			const outcome = await runContainer(config, arm, task, signal);
			const elapsed = performance.now() - start;
			signal.throwIfAborted();
			const total = totals[arm];
			total.elapsed += elapsed;
			if (outcome.kind === "invalid") {
				pair[arm] = `failed (${outcome.reason}), ${Math.round(elapsed)} ms`;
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
			pair[arm] = `${passed ? "passed" : "failed"}${regression ? " (regression)" : ""}, ${Math.round(elapsed)} ms`;
		}
		rows.push(`${task.id} | ${pair.pi} | ${pair.lyra}`);
	}
	signal.throwIfAborted();
	const summary = (total: typeof totals.pi) =>
		`${total.passed}/${tasks.length} passed, ${total.regressions} regressions, ${Math.round(total.elapsed)} ms`;
	ctx.ui.notify(
		[
			`Installed CLI comparison | ${label} | ${image}`,
			"Usage and cost unknown. Not saved to replay history.",
			`Pi: ${summary(totals.pi)}`,
			`Lyra: ${summary(totals.lyra)}`,
			...rows,
		].join("\n"),
		"info",
	);
}
