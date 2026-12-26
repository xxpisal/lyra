import { describe, expect, it } from "vitest";
import { STATECHART_SUB_HARNESS } from "../src/presets.ts";
import { formatStatechartReport, renderStatechartMermaid, validateStatechart } from "../src/statechart.ts";

describe("pstack statechart validator and renderer", () => {
	it("validates a well-formed async retry statechart and renders Mermaid stateDiagram-v2", () => {
		const spec = {
			name: "Checkout Payment",
			initial: "idle",
			states: ["idle", "submitting", "succeeded", "failed"],
			terminalStates: ["succeeded"],
			transitions: [
				{ from: "idle", event: "submit", to: "submitting" },
				{ from: "submitting", event: "ok", to: "succeeded" },
				{ from: "submitting", event: "error", to: "failed" },
				{ from: "failed", event: "retry", to: "submitting", guard: "attempts < 3" },
				{ from: "failed", event: "cancel", to: "idle" },
			],
			invariants: ["Never charge twice for the same idempotency key"],
		};

		const check = validateStatechart(spec);
		expect(check.valid).toBe(true);
		expect(check.errors).toEqual([]);
		expect(check.unreachableStates).toEqual([]);
		expect(check.deadEndStates).toEqual([]);

		const mermaid = renderStatechartMermaid(spec);
		expect(mermaid).toContain("stateDiagram-v2");
		expect(mermaid).toContain("[*] --> idle");
		expect(mermaid).toContain("failed --> submitting: retry [attempts < 3]");
		expect(mermaid).toContain("succeeded --> [*]");

		const report = formatStatechartReport(spec, check);
		expect(report).toContain("## Statechart: Checkout Payment [VALID]");
		expect(report).toContain("Never charge twice");
	});

	it("detects unreachable states, dead-end non-terminal states, undefined targets, and duplicates", () => {
		const spec = {
			name: "Broken Flow",
			initial: "start",
			states: ["start", "stuck", "orphan"],
			transitions: [
				{ from: "start", event: "go", to: "stuck" },
				{ from: "start", event: "go", to: "stuck" },
				{ from: "start", event: "bad", to: "ghost" },
			],
		};

		const check = validateStatechart(spec);
		expect(check.valid).toBe(false);
		expect(check.unreachableStates).toEqual(["orphan"]);
		expect(check.deadEndStates).toEqual(["stuck", "orphan"]);
		expect(check.errors.some((e) => e.includes('undefined target state "ghost"'))).toBe(true);
		expect(check.errors.some((e) => e.includes("Duplicate transition"))).toBe(true);
	});

	it("configures the built-in statechart sub-harness preset as read-only", () => {
		expect(STATECHART_SUB_HARNESS.id).toBe("statechart");
		expect(STATECHART_SUB_HARNESS.permissionGate).toEqual({ kind: "readonly_only" });
		expect(STATECHART_SUB_HARNESS.tools).toEqual({ kind: "preset", preset: "readonly" });
	});
});
