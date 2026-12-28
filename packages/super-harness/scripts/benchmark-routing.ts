// From repo root: PI_OFFLINE=1 node --conditions=source packages/super-harness/scripts/benchmark-routing.ts
import assert from "node:assert/strict";
import {
	type Api,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	type Model,
	normalizeContext,
} from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { isFastFallbackDisabled } from "../src/factory.ts";
import { ProviderHealthTracker } from "../src/failover.ts";
import { routeRequests } from "../src/routing.ts";

assert(!isFastFallbackDisabled(), "Unset LYRA_DISABLE_FAST_FALLBACK and any identical fast/balanced/deep model pins");
const warmup = 2_000;
const samples = 10_000;
const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
const primary = fauxProvider({ provider: "first", models: [{ id: "main", cost }] }).getModel();
const backup = fauxProvider({ provider: "second", models: [{ id: "backup", cost }] }).getModel();
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] });
// Routing only reads the catalog. Never construct a runtime or resolve credentials.
const registry = { getAvailable: () => [primary, backup] } as ModelRegistry;

function scenario(name: "baseline" | "disabled" | "healthy" | "quota") {
	const quota = name === "quota";
	const health = new ProviderHealthTracker();
	const policy = {
		enabled: name !== "disabled",
		models: ["second/backup"],
		allowPaid: true,
		allowCrossProvider: true,
	};
	const route =
		name === "baseline"
			? undefined
			: routeRequests(
					registry,
					{ policy, health, remaining: () => ({}), notify: () => {} },
					{ blocked: () => false, charge: () => {}, terminal: () => assert.fail("Unexpected terminal failure") },
				);
	let primaryCalls = 0;
	let backupCalls = 0;
	function stream(model: Model<Api>) {
		const events = createAssistantMessageEventStream();
		const source = model === primary;
		if (source) primaryCalls++;
		else backupCalls++;
		const identity = { api: model.api, provider: model.provider, model: model.id };
		if (source && quota) {
			const error = fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 insufficient_quota" });
			events.push({ type: "error", reason: "error", error: { ...error, ...identity } });
		} else {
			const message = { ...fauxAssistantMessage("ok"), ...identity };
			events.push({ type: "start", partial: { ...message, content: [] } });
			events.push({
				type: "text_start",
				contentIndex: 0,
				partial: { ...message, content: [{ type: "text", text: "" }] },
			});
			events.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
			events.push({ type: "text_end", contentIndex: 0, content: "ok", partial: message });
			events.push({ type: "done", reason: "stop", message });
		}
		return events;
	}

	const times: number[] = [];
	async function run(measure: boolean) {
		// Otherwise subsequent quota trials would skip the exhausted primary entirely.
		if (quota) health.markHealthy(primary.provider);
		primaryCalls = backupCalls = 0;
		let completed: string | undefined;
		const start = performance.now();
		const events = route ? route(primary, context, {}, stream) : stream(primary);
		for await (const event of events) {
			if (event.type === "done") completed = event.message.model;
			if (event.type === "error") assert.fail(event.error.errorMessage ?? "Unexpected error");
		}
		const elapsedUs = (performance.now() - start) * 1000;
		assert.equal(primaryCalls, 1, name);
		assert.equal(backupCalls, quota ? 1 : 0, name);
		assert.equal(completed, quota ? backup.id : primary.id, name);
		if (quota) assert.equal(health.getState(primary.provider).kind, "exhausted");
		if (measure) times.push(elapsedUs);
	}
	return { name, run, times };
}

const cases = [scenario("baseline"), scenario("disabled"), scenario("healthy"), scenario("quota")];
for (let i = 0; i < warmup + samples; i++) {
	for (const trial of cases) await trial.run(i >= warmup);
}
console.log(`${process.version}, ${warmup} warmup + ${samples} measured requests per case, microseconds/request`);
for (const { name, times } of cases) {
	times.sort((a, b) => a - b);
	const percentile = (p: number) => times[Math.ceil(p * times.length) - 1]!.toFixed(2);
	console.log(`${name}: p50=${percentile(0.5)} p95=${percentile(0.95)}`);
}
