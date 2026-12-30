import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as agy from "../src/agy.ts";
import { registerSpecialistCommands, specialistGuidance } from "../src/specialist-commands.ts";
import { SpecialistSession } from "../src/specialists.ts";

function commands() {
	const session = new SpecialistSession();
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const available = vi.fn(() => true);
	const changed = vi.fn();
	const direct = vi.fn(async () => {});
	const blocked = vi.fn<() => string | undefined>();
	const getActiveTools = vi.fn(() => ["invoke_harness"]);
	registerSpecialistCommands({ registerCommand, getActiveTools } as unknown as ExtensionAPI, session, {
		available,
		blocked,
		changed,
		direct,
	});
	const notify = vi.fn();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);
	const ctx = { cwd: "/workspace", hasUI: true, ui: { notify, confirm } } as unknown as ExtensionCommandContext;
	const run = (name: string, args: string, context = ctx) => {
		const command = registerCommand.mock.calls.find(([id]) => id === name)![1];
		return command.handler(args, context);
	};
	return { session, available, blocked, getActiveTools, changed, direct, notify, confirm, ctx, run };
}

afterEach(() => vi.restoreAllMocks());

describe("/parallel", () => {
	it("sets a session cap, leaves it unchanged on status or invalid input, and restores the batch default", async () => {
		const { run, session, notify } = commands();
		await run("parallel", "off");
		expect(session.limit).toBe(1);
		await run("parallel", " limit 3 ");
		expect(specialistGuidance(session)).toContain("concurrency limit: 3");
		await run("parallel", "status");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("limit 3"), "info");
		for (const value of ["0", "limit 9", "2.5", "limit 1 extra"]) {
			await run("parallel", value);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Usage:"), "warning");
			expect(session.limit).toBe(3);
		}
		await run("parallel", "8");
		expect(session.limit).toBe(8);
		await run("parallel", "on");
		expect(session.limit).toBe(Infinity);
		expect(specialistGuidance(session)).not.toContain("concurrency limit");
	});
});

describe("/agy", () => {
	it("reports discovery without enabling routing or dispatching malformed controls", async () => {
		const find = vi.spyOn(agy, "findAgy").mockReturnValueOnce(undefined).mockReturnValue("/mock/agy");
		const { run, ctx, notify, confirm, direct } = commands();
		await run("agy", "");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(agy.AGY_MISSING), "info");
		await run("agy", "status");
		expect(find).toHaveBeenCalledWith(ctx.cwd);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("routing: off. Found /mock/agy"), "info");
		for (const args of ["on now", "OFF", "only please", "cancel task", "help"]) {
			await run("agy", args);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Usage:"), "warning");
		}
		expect(confirm).not.toHaveBeenCalled();
		expect(direct).not.toHaveBeenCalled();
	});

	it("bounds whole-unit wall limits per session and never dispatches malformed controls", async () => {
		vi.spyOn(agy, "findAgy").mockReturnValue("/mock/agy");
		const { run, session, notify, direct, confirm } = commands();
		for (const [value, ms] of [
			["1s", 1000],
			["90s", 90_000],
			["1h", 3_600_000],
			["15m", 900_000],
		] as const) {
			await run("agy", `timeout ${value}`);
			expect(session.agyTimeoutMs).toBe(ms);
		}
		await run("agy", "status");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("idle. Session wall timeout: 15m"), "info");
		await run("agy", "timeout");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("15m"), "info");
		for (const value of [
			"0s",
			"1.5m",
			"61m",
			"3601s",
			"-1s",
			"15",
			"1ms",
			"5m extra",
			"default now",
			"5m\nEdit tests",
		]) {
			await run("agy", `timeout ${value}`);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("1s to 1h"), "warning");
			expect(session.agyTimeoutMs).toBe(900_000);
		}
		expect(new SpecialistSession().agyTimeoutMs).toBe(300_000);
		await run("agy", "timeout default");
		expect(session.agyTimeoutMs).toBe(300_000);
		await run("agy", "timeout 10m");
		session.reset();
		expect(session.agyTimeoutMs).toBe(300_000);
		expect(session.mode).toBe("off");
		expect(direct).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
	});

	it("rejects automatic delegation rather than treating it as a task or changing routing", async () => {
		const { run, session, notify, direct, confirm } = commands();
		for (const args of ["auto", "AUTO on", "auto Fix tests"]) {
			await run("agy", args);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("approval of the exact task"), "warning");
		}
		expect(session.mode).toBe("off");
		expect(direct).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
	});

	it("requires availability and interactive approval, and ignores stale approvals", async () => {
		const { run, session, available, changed, confirm, ctx } = commands();
		available.mockReturnValueOnce(false);
		await run("agy", "on");
		await run("agy", "only", { ...ctx, hasUI: false });
		expect(confirm).not.toHaveBeenCalled();
		confirm.mockResolvedValueOnce(false);
		await run("agy", "only");
		const pending = run("agy", "on");
		await run("agy", "cancel");
		await pending;
		expect(confirm.mock.calls[1][2]?.signal?.aborted).toBe(true);
		expect(session.mode).toBe("off");
		expect(changed).not.toHaveBeenCalled();
	});

	it("changes guidance on approval, cancels pending work without changing mode, and disables without prompting", async () => {
		const { run, session, confirm, changed, direct } = commands();
		expect(specialistGuidance(session)).toContain("Do not invoke agy");
		await run("agy", "on");
		expect(confirm.mock.calls[0][1]).toContain(agy.AGY_NOTICE);
		expect(session.mode).toBe("on");
		expect(specialistGuidance(session)).toContain("pinned native specialists native");
		const previous = session.agySignal;
		await run("agy", "only");
		expect(previous.aborted).toBe(true);
		expect(confirm.mock.calls[1][1]).toContain("No fallback");
		expect(specialistGuidance(session)).toContain("Never request native specialists");
		const active = session.agySignal;
		await run("agy", "cancel");
		expect(active.aborted).toBe(true);
		expect(session.agySignal.aborted).toBe(false);
		expect(session.mode).toBe("only");
		await run("agy", "off");
		expect(session.mode).toBe("off");
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(changed).toHaveBeenCalledTimes(3);
		expect(direct).not.toHaveBeenCalled();
	});

	it("dispatches a one-shot task even while routing is off, without granting future permission", async () => {
		const { run, session, direct, changed, ctx, confirm } = commands();
		await run("agy", "  Update tests\nKeep fixtures.  ");
		expect(direct).toHaveBeenCalledExactlyOnceWith("Update tests\nKeep fixtures.", ctx);
		expect(session.mode).toBe("off");
		expect(changed).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
	});
});

describe("/permissions", () => {
	it("restricts only AGY, cancels outstanding work and never restores earlier routing", async () => {
		const { run, session, direct, notify, confirm } = commands();
		await run("agy", "on");
		const pending = session.agySignal;
		await run("permissions", "agy deny");
		expect(pending.aborted).toBe(true);
		expect(session.mode).toBe("off");
		expect(specialistGuidance(session)).toContain("AGY is denied");
		await run("agy", "cancel");
		expect(session.agySignal.aborted).toBe(true);
		await run("agy", "on");
		await run("agy", "Edit tests");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("blocked"), "warning");
		expect(direct).not.toHaveBeenCalled();
		for (const action of ["full", "auto", "agy allow", "agy ask now"]) {
			await run("permissions", action);
			expect(session.agyPermission).toBe("deny");
		}
		await run("permissions", "agy ask");
		expect(session.agySignal.aborted).toBe(false);
		expect(session.mode).toBe("off");
		expect(confirm).toHaveBeenCalledOnce();
		await run("permissions", "status");
		expect(notify).toHaveBeenLastCalledWith(
			expect.stringContaining("Native and shell permissions unchanged"),
			"info",
		);
	});

	it("does not silently enable native specialists when denying AGY in only mode", async () => {
		const { run, session, notify } = commands();
		await run("agy", "only");
		await run("permissions", "agy deny");
		expect(session.mode).toBe("only");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Native specialists remain disabled"), "info");
		expect(specialistGuidance(session)).toContain("Native specialists are also blocked");
		await run("agy", "off");
		expect(session.mode).toBe("off");
		expect(session.agySignal.aborted).toBe(true);
	});

	it("explains host restrictions, including policy changes during approval, without overriding them", async () => {
		const { run, available, blocked, getActiveTools, session, direct, notify } = commands();
		blocked.mockReturnValueOnce(undefined).mockReturnValueOnce("Finite session budget.");
		await run("agy", "only");
		expect(session.mode).toBe("off");
		expect(notify).toHaveBeenLastCalledWith("Finite session budget.", "warning");
		getActiveTools.mockReturnValueOnce([]);
		await run("agy", "Edit tests");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("disables invoke_harness"), "warning");
		expect(direct).not.toHaveBeenCalled();
		await run("permissions", "agy deny");
		available.mockReturnValue(false);
		await run("permissions", "agy ask");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Session policy"), "warning");
		expect(session.agyPermission).toBe("deny");
	});
});
