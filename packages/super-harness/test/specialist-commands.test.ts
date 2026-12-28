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
	registerSpecialistCommands({ registerCommand } as unknown as ExtensionAPI, session, { available, changed, direct });
	const notify = vi.fn();
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);
	const ctx = { cwd: "/workspace", hasUI: true, ui: { notify, confirm } } as unknown as ExtensionCommandContext;
	const run = (name: string, args: string, context = ctx) => {
		const command = registerCommand.mock.calls.find(([id]) => id === name)![1];
		return command.handler(args, context);
	};
	return { session, available, changed, direct, notify, confirm, ctx, run };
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
