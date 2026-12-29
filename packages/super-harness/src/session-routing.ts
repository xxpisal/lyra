/** Session-owned Lyra controls and passive health for parent and child requests. */
import { isRetryableAssistantError, type Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendAuditEntry } from "./audit.ts";
import { isFastFallbackDisabled } from "./factory.ts";
import {
	configuredModel,
	type FallbackPolicy,
	formatProviderHealthSummary,
	isFreeLocalModel,
	loadFallbackPolicy,
	ProviderHealthTracker,
	resolveFailoverModel,
} from "./failover.ts";
import { type RequestRouting, routeRequests } from "./routing.ts";

const usage = "/fallback on|off | order <provider/id,...> | cost | paid on|off | cross-provider on|off";

async function previewCostOrder(policy: FallbackPolicy, ctx: ExtensionContext) {
	if (!ctx.hasUI || ctx.mode !== "tui") {
		ctx.ui.notify("/fallback cost requires an interactive terminal.", "warning");
		return;
	}
	const original = policy.models;
	if (original.length < 2) {
		ctx.ui.notify("Set at least two models with /fallback order first.", "info");
		return;
	}
	const available = ctx.modelRegistry.getAvailable();
	const ranked = original.map((spec) => {
		const model = configuredModel(available, spec);
		let estimate = Infinity;
		if (model && model.api !== "pi-virtual") {
			const { input, output } = model.cost;
			if (isFreeLocalModel(model)) estimate = 0;
			else if (input > 0 && output > 0) estimate = (10_000 * input + 1_000 * output) / 1_000_000;
		}
		return { spec, estimate };
	});
	ranked.sort((a, b) => a.estimate - b.estimate);
	const preview = [
		"Advertised standard rates for 10,000 uncached input and 1,000 output tokens (USD estimate, not a bill).",
		`Current: ${original.join(" -> ")}`,
		"Proposed order (unknown or zero remote rates last):",
		...ranked.map(({ spec, estimate }) => `${spec}: ${Number.isFinite(estimate) ? `$${estimate}` : "unknown"}`),
	].join("\n");
	if (ranked.every(({ spec }, i) => spec === original[i])) {
		ctx.ui.notify(`${preview}\nOrder unchanged.`, "info");
		return;
	}
	if (!(await ctx.ui.confirm("Apply this fallback order for this session?", preview))) return;
	// Every order edit replaces the readonly array, including another confirmed preview.
	if (policy.models !== original) {
		ctx.ui.notify("Fallback order changed during confirmation. Run /fallback cost again.", "warning");
		return;
	}
	policy.models = ranked.map(({ spec }) => spec);
	ctx.ui.notify(`Fallback order: ${policy.models.join(" -> ")}`, "info");
}

export function registerSessionRouting(
	pi: ExtensionAPI,
	agentDir: string | undefined,
	remaining: RequestRouting["remaining"],
	charge: (usage: Usage) => void,
) {
	const policy = loadFallbackPolicy(agentDir);
	const health = new ProviderHealthTracker();
	let blocked = false;
	let terminal = false;
	let usingFallback = false;

	function routing(ctx: ExtensionContext): RequestRouting {
		return {
			policy,
			health,
			remaining,
			get scopedModels() {
				return ctx.scopedModels;
			},
			notify(message, target) {
				if (target) {
					usingFallback = true;
					appendAuditEntry(ctx.cwd, { kind: "provider_failover", harnessId: "lyra", detail: message });
				}
				ctx.ui.notify(`Lyra fallback: ${message}`, "warning");
			},
		};
	}

	pi.on("session_start", (_, ctx) => {
		ctx.modelRegistry.sessionStream = routeRequests(ctx.modelRegistry, routing(ctx), {
			charge,
			blocked: () => blocked || ctx.model?.api === "pi-virtual",
			terminal: () => {
				terminal = true;
			},
		});
	});
	pi.on("agent_start", () => {
		blocked = false;
		terminal = false;
		usingFallback = false;
	});
	pi.on("turn_end", (event, ctx) => {
		// Pi schedules retries after this boundary. Stop only a handled retryable failure,
		// not normal continuations, and never change persistent retry settings.
		if (terminal && event.message.role === "assistant" && isRetryableAssistantError(event.message)) ctx.abort();
		// This boundary runs after the tool batch, before any continuation request.
		blocked = true;
	});
	pi.on("model_select", () => {
		usingFallback = false;
	});

	const status = () =>
		`Session fallback: ${policy.enabled ? "on" : "off"}${isFastFallbackDisabled() ? " (disabled by model pin)" : ""}; paid: ${policy.allowPaid ? "on" : "off"}; cross-provider: ${policy.allowCrossProvider ? "on" : "off"}`;
	pi.registerCommand("fallback", {
		description: `Configure session fallback (${usage})`,
		handler: async (args, ctx) => {
			const [command, ...values] = args.trim().split(/\s+/);
			const value = values[0];
			if (command === "cost" && !values.length) return previewCostOrder(policy, ctx);
			if (command === "order" && values.length) {
				const models = values.flatMap((x) => x.split(",")).filter(Boolean);
				const available = ctx.modelRegistry.getAvailable();
				const order = new Set<string>();
				for (const spec of models) {
					// A sibling can become cross-provider after /model or in a child request.
					const model = spec.includes("/") ? configuredModel(available, spec) : undefined;
					if (!model || model.api === "pi-virtual") {
						order.clear();
						break;
					}
					order.add(spec);
				}
				if (!order.size) {
					ctx.ui.notify(
						"Use an explicit provider/id for each available physical fallback. Order unchanged.",
						"warning",
					);
					return;
				}
				policy.models = [...order];
			} else if ((command === "on" || command === "off") && !values.length) {
				policy.enabled = command === "on";
			} else if (
				(command === "paid" || command === "cross-provider") &&
				values.length === 1 &&
				(value === "on" || value === "off")
			) {
				if (command === "paid") policy.allowPaid = value === "on";
				else policy.allowCrossProvider = value === "on";
			} else if (command && command !== "order") {
				ctx.ui.notify(`Usage: ${usage}`, "warning");
				return;
			}
			ctx.ui.notify(
				`${status()}\nOrder: ${policy.models.join(" -> ") || "none"}\n${usage}\nRemote or unknown pricing requires paid on. Cross-provider sends the conversation to the named provider.`,
				"info",
			);
		},
	});
	for (const command of ["health", "providers"]) {
		pi.registerCommand(command, {
			description: `Passive provider health, limits and fallback order (/${command} [reset])`,
			handler: async (args, ctx) => {
				if (args.trim().toLowerCase() === "reset") {
					health.reset();
					usingFallback = false;
					ctx.ui.notify("Reset health status for all providers.", "info");
					return;
				}
				const available = ctx.modelRegistry.getAvailable();
				const now = Date.now();
				const lines = [formatProviderHealthSummary(available, health, ctx.model, policy.models, now), status()];
				if (policy.enabled && !isFastFallbackDisabled() && ctx.model && policy.models.length) {
					const scoped = ctx.scopedModels;
					const target = resolveFailoverModel({
						...policy,
						configuredFallbacks: policy.models,
						failedModel: ctx.model,
						availableModels: available,
						health,
						now,
						thinkingLevel: pi.getThinkingLevel(),
						eligible: (m) =>
							!scoped.length || scoped.some(({ model }) => model.provider === m.provider && model.id === m.id),
					});
					lines.push(
						target
							? `Eligible fallback: ${target.provider}/${target.id} (subject to request limits and budget)`
							: "No eligible fallback. Check cooldowns, /fallback permissions, model scope and capabilities.",
					);
				}
				ctx.ui.notify(lines.join("\n"), "info");
			},
		});
	}
	return {
		routing,
		get usingFallback() {
			return usingFallback;
		},
	};
}
