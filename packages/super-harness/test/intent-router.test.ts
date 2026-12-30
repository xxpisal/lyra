import { type ExtensionAPI, type ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { classifyIntent, formatIntentPlan, registerIntentRouter } from "../src/intent-router.ts";

describe("Smart Intent Router (/go)", () => {
	it("classifies read-only, focused, high blast-radius, hard concurrency, and approved-board goals deterministically", () => {
		const readOnly = classifyIntent("Explain how pinRouting prevents model fallback");
		expect(readOnly.mode).toBe("direct");
		expect(readOnly.risk).toBe("low");

		const highRisk = classifyIntent("Update Stripe billing webhook and OAuth token refresh");
		expect(highRisk.risk).toBe("high");
		expect(highRisk.recommendedCommand).toContain("/high-trust");

		const hardBug = classifyIntent("Fix intermittent race condition in worker pool");
		expect(hardBug.mode).toBe("speculative-best-of-n");
		expect(hardBug.risk).toBe("medium");

		const mission = classifyIntent("Run the backlog", { hasApprovedBoard: true, readyAfkTasks: 3, hasSandbox: true });
		expect(mission.mode).toBe("isolated-mission");
		expect(mission.recommendedCommand).toBe("/autopilot preview");

		const focused = classifyIntent("Add pagination helper to list view");
		expect(focused.mode).toBe("scoped-worker");
		expect(focused.recommendedCommand).toBe("/phased Add pagination helper to list view");

		expect(formatIntentPlan(focused)).toContain("Smart Intent Plan");
	});

	it("prefills editor with the recommended command in TUI without auto-submitting", async () => {
		const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
		const pi = {
			registerCommand(
				name: string,
				def: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
			) {
				commands.set(name, def.handler);
			},
		} as unknown as ExtensionAPI;

		registerIntentRouter(pi, () => true);
		const notify = vi.fn();
		const setEditorText = vi.fn();
		const ctx = {
			cwd: "/tmp/lyra-go-test",
			hasUI: true,
			mode: "tui",
			sessionManager: SessionManager.inMemory("/tmp/lyra-go-test"),
			ui: { notify, setEditorText },
		} as unknown as ExtensionCommandContext;

		const handler = commands.get("go");
		expect.assert(handler);
		await handler("Fix OAuth session expiry check", ctx);
		expect(notify).toHaveBeenCalledOnce();
		expect(setEditorText).toHaveBeenCalledWith("/high-trust Fix OAuth session expiry check");
	});
});
