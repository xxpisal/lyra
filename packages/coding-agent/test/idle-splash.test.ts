import { Text } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import { IdleSplash } from "../src/modes/interactive/components/idle-splash.ts";

describe("idle splash", () => {
	test("centers startup content in the empty transcript", () => {
		const splash = new IdleSplash(
			new Text("LYRA", 0, 0),
			() => 7,
			() => true,
		);
		const lines = splash.render(20);
		expect(lines).toHaveLength(7);
		expect(lines[3]).toContain("LYRA");
		expect(lines[0]).toBe("");
		expect(lines[6]).toBe("");
	});

	test("renders nothing once the session has messages", () => {
		let idle = true;
		const splash = new IdleSplash(
			new Text("LYRA", 0, 0),
			() => 7,
			() => idle,
		);
		expect(splash.render(20).some((line) => line.includes("LYRA"))).toBe(true);
		idle = false;
		expect(splash.render(20)).toEqual([]);
	});
});
