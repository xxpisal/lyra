// Exercise the session command without issuing requests or changing registry models.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerSessionRouting } from "../src/session-routing.ts";

function setup(mode = "tui") {
	const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
	const pi = { registerCommand, on: vi.fn() } as unknown as ExtensionAPI;
	const session = registerSessionRouting(pi, "/nonexistent", vi.fn(), vi.fn());
	const confirm = vi.fn<ExtensionCommandContext["ui"]["confirm"]>().mockResolvedValue(true);
	const notify = vi.fn();
	const model = (id: string, input: number, output: number, baseUrl = "https://example.org") => ({
		provider: "p",
		id,
		baseUrl,
		cost: { input, output, cacheRead: 0, cacheWrite: 0 },
	});
	const available = [
		model("extra", 0.01, 0.01),
		model("zero", 0, 0),
		model("a", 2, 1),
		model("b", 1, 11),
		model("cheap", 1, 5),
		model("local", 0, 0, "http://localhost:8080"),
	];
	const ctx = {
		mode,
		hasUI: true,
		ui: { confirm, notify },
		modelRegistry: { getAvailable: () => available },
	} as unknown as ExtensionCommandContext;
	const command = registerCommand.mock.calls.find(([name]) => name === "fallback")![1];
	return { run: (args: string) => command.handler(args, ctx), policy: session.routing(ctx).policy, confirm, notify };
}

describe("/fallback cost", () => {
	it("previews only configured models, preserves ties and unknowns, and changes no grants", async () => {
		const { run, policy, confirm, notify } = setup();
		await run("order p/zero,p/b,p/a,p/cheap,p/local");
		policy.models = [...policy.models, "gone/missing"];
		const original = { ...policy };
		confirm.mockResolvedValueOnce(false);
		await run("cost");
		expect(policy).toEqual(original);
		const preview = confirm.mock.calls[0][1];
		expect(preview).toContain("10,000 uncached input and 1,000 output");
		expect(preview).toContain("p/cheap: $0.015");
		expect(preview).not.toContain("p/extra");
		await run("cost");
		expect(policy).toEqual({ ...original, models: ["p/local", "p/cheap", "p/b", "p/a", "p/zero", "gone/missing"] });
		await run("cost");
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Order unchanged"), "info");
	});

	it("does not overwrite an explicit order entered during confirmation", async () => {
		const { run, policy, confirm } = setup();
		await run("order p/a,p/cheap");
		confirm.mockImplementationOnce(async () => {
			await run("order p/b");
			return true;
		});
		await run("cost");
		expect(policy.models).toEqual(["p/b"]);
	});

	it("rejects noninteractive calls even with a UI bridge", async () => {
		const { run, policy, confirm } = setup("rpc");
		await run("order p/a,p/cheap");
		await run("cost");
		expect(confirm).not.toHaveBeenCalled();
		expect(policy.models).toEqual(["p/a", "p/cheap"]);
	});
});
