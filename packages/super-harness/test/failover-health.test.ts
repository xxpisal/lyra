import { fauxProvider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { formatProviderHealthSummary, ProviderHealthTracker } from "../src/failover.ts";

function pause(until: number) {
	return `Codex account paused. Earliest reset: ${new Date(until).toISOString()}. Review prior tool effects before continuing.`;
}

describe("passive fallback health", () => {
	it("avoids a depleted model only until a matching reported reset", () => {
		const health = new ProviderHealthTracker();
		health.recordResponse(
			"p",
			200,
			{ "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-tokens": "60s" },
			1000,
			"a",
		);
		expect(health.isAvailable("p", 1001, "a")).toBe(true);
		health.recordResponse(
			"p",
			200,
			{ "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "60s" },
			1000,
			"a",
		);
		expect(health.isAvailable("p", 1001, "a")).toBe(false);
		expect(health.isAvailable("p", 1001, "b")).toBe(true);
		expect(health.isAvailable("p", 61000, "a")).toBe(true);
	});
	it("keeps a pool pause through late successes and shorter failures until the exact reset", () => {
		const health = new ProviderHealthTracker();
		health.recordError("pool", pause(60_000), 1000, undefined, undefined, "a");
		health.recordResponse("pool", 200, {}, 2000, "a");
		health.recordResponse("pool", 200, {}, 3000, "b");
		health.recordError("pool", pause(20_000), 4000);
		health.recordResponse("pool", 503, { "retry-after": "1" }, 5000, "b");
		expect(health.getState("pool", 6000)).toMatchObject({ kind: "cooldown", untilMs: 60_000, reason: "rate limit" });
		for (const id of ["a", "b", "c"]) {
			expect(health.isAvailable("pool", 59_999, id)).toBe(false);
			expect(health.isAvailable("pool", 60_000, id)).toBe(true);
		}
	});

	it("shows independent model deadlines after a pool pause expires and a sibling succeeds", () => {
		const health = new ProviderHealthTracker();
		const { models } = fauxProvider({ provider: "pool", models: [{ id: "a" }, { id: "b" }, { id: "c" }] });
		health.recordResponse("pool", 429, { "retry-after": "60" }, 0, "a");
		health.recordResponse("pool", 503, { "retry-after": "1" }, 1000, "a");
		health.recordError("pool", pause(10_000), 2000);
		health.recordResponse("pool", 503, { "retry-after": "20" }, 3000, "b");
		health.recordResponse("pool", 200, {}, 4000, "c");
		const summary = (now: number) => formatProviderHealthSummary(models, health, models[0], [], now);
		expect(summary(5000)).toContain("cooldown 5s (rate limit, all models)");
		expect(summary(10_000)).toContain("a 50s (rate limit), b 13s (transient)");
		expect(health.isAvailable("pool", 10_000, "c")).toBe(true);
		expect(summary(23_000)).not.toContain("(transient)");
		expect(summary(60_000)).not.toContain("cooldown");
	});

	it("clears both scopes on provider reset and all tracked providers on session reset", () => {
		const health = new ProviderHealthTracker();
		health.recordError("pool", pause(60_000), 0);
		health.recordResponse("pool", 503, {}, 0, "a");
		health.recordError("other", "insufficient_quota", 0);
		health.markHealthy("pool", 1);
		expect(health.isAvailable("pool", 2, "a")).toBe(true);
		expect(health.isAvailable("other", 2)).toBe(false);
		health.recordError("pool", pause(60_000), 3);
		health.reset();
		expect(health.isAvailable("pool", 4)).toBe(true);
		expect(health.isAvailable("other", 4)).toBe(true);
	});
});
