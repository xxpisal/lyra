import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderLyraIdleLogoLines } from "../src/header.ts";
import {
	checkLatestLyraRelease,
	compareLyraVersions,
	formatLyraUpdateNotice,
	isNewerLyraVersion,
	LYRA_UPDATE_CHECK_TTL_MS,
	readFreshCachedLyraVersion,
	shouldRunLyraUpdateCheck,
} from "../src/update-check.ts";

afterEach(() => {
	vi.unstubAllEnvs();
});

const fakeTheme = {
	getColorMode: () => "truecolor" as const,
	fg: (_token: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Parameters<typeof renderLyraIdleLogoLines>[0];

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

describe("compareLyraVersions", () => {
	it("treats 1.0.9 as older than 1.0.10 after stripping a leading v", () => {
		expect(compareLyraVersions("1.0.9", "1.0.10")).toBeLessThan(0);
		expect(compareLyraVersions("v1.0.9", "v1.0.10")).toBeLessThan(0);
		expect(isNewerLyraVersion("v1.0.10", "1.0.9")).toBe(true);
	});

	it("ignores equal or older latest versions", () => {
		expect(isNewerLyraVersion("1.0.9", "1.0.9")).toBe(false);
		expect(isNewerLyraVersion("v1.0.8", "1.0.9")).toBe(false);
		expect(compareLyraVersions("1.0.9", "v1.0.9")).toBe(0);
	});
});

describe("shouldRunLyraUpdateCheck", () => {
	it("runs only in interactive TUI mode", () => {
		expect(shouldRunLyraUpdateCheck("tui")).toBe(true);
		expect(shouldRunLyraUpdateCheck("print")).toBe(false);
		expect(shouldRunLyraUpdateCheck("json")).toBe(false);
		expect(shouldRunLyraUpdateCheck("rpc")).toBe(false);
	});

	it("stays off when LYRA_NO_UPDATE_CHECK=1", () => {
		vi.stubEnv("LYRA_NO_UPDATE_CHECK", "1");
		expect(shouldRunLyraUpdateCheck("tui")).toBe(false);
	});
});

describe("checkLatestLyraRelease", () => {
	let tempRoot: string;
	let cachePath: string;

	beforeEach(() => {
		tempRoot = mkdtempSync(join(tmpdir(), "lyra-update-check-"));
		cachePath = join(tempRoot, "update-check.json");
		mkdirSync(tempRoot, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("returns a fresh cache hit without fetching", async () => {
		const now = 1_700_000_000_000;
		writeFileSync(cachePath, `${JSON.stringify({ latestVersion: "1.0.10", checkedAt: now - 60_000 })}\n`);
		const fetchFn = vi.fn();

		await expect(
			checkLatestLyraRelease({
				cachePath,
				fetchFn,
				now: () => now,
			}),
		).resolves.toBe("1.0.10");
		expect(fetchFn).not.toHaveBeenCalled();
		expect(readFreshCachedLyraVersion({ cachePath, now: () => now })).toBe("1.0.10");
	});

	it("fetches and rewrites the cache after the TTL expires", async () => {
		const now = 1_700_000_000_000;
		writeFileSync(
			cachePath,
			`${JSON.stringify({ latestVersion: "1.0.9", checkedAt: now - LYRA_UPDATE_CHECK_TTL_MS - 1 })}\n`,
		);
		const fetchFn = vi.fn(async () => jsonResponse({ tag_name: "v1.0.10" }));

		await expect(
			checkLatestLyraRelease({
				cachePath,
				fetchFn,
				now: () => now,
			}),
		).resolves.toBe("1.0.10");
		expect(fetchFn).toHaveBeenCalledOnce();
		expect(JSON.parse(readFileSync(cachePath, "utf-8"))).toEqual({
			latestVersion: "1.0.10",
			checkedAt: now,
		});
		expect(readFreshCachedLyraVersion({ cachePath, now: () => now })).toBe("1.0.10");
	});

	it("fails silently on network errors and keeps a stale cache if present", async () => {
		const now = 1_700_000_000_000;
		writeFileSync(
			cachePath,
			`${JSON.stringify({ latestVersion: "1.0.10", checkedAt: now - LYRA_UPDATE_CHECK_TTL_MS - 1 })}\n`,
		);
		const fetchFn = vi.fn(async () => {
			throw new Error("offline");
		});

		await expect(
			checkLatestLyraRelease({
				cachePath,
				fetchFn,
				now: () => now,
			}),
		).resolves.toBe("1.0.10");
	});

	it("fails silently when GitHub rate-limits the request", async () => {
		const fetchFn = vi.fn(async () => jsonResponse({ message: "rate limited" }, 403));
		await expect(checkLatestLyraRelease({ cachePath, fetchFn, now: () => 1 })).resolves.toBeUndefined();
	});

	it("does not fetch when LYRA_NO_UPDATE_CHECK=1", async () => {
		vi.stubEnv("LYRA_NO_UPDATE_CHECK", "1");
		const fetchFn = vi.fn();
		await expect(checkLatestLyraRelease({ cachePath, fetchFn })).resolves.toBeUndefined();
		expect(fetchFn).not.toHaveBeenCalled();
	});
});

describe("idle splash update notice", () => {
	it("renders the idle LYRA screen without an update notice", () => {
		const lines = renderLyraIdleLogoLines(fakeTheme, 80, "v1.0.9 · Grok 4.7 medium").map((line) =>
			line.replace(/\x1b\[[0-9;]*m/g, ""),
		);
		expect(lines.at(-1)).toContain("V1.0.9 · GROK 4.7 MEDIUM");
		expect(lines.join("\n")).not.toContain("UPDATE AVAILABLE");
	});

	it("renders a quiet update line directly beneath the idle subtitle", () => {
		const notice = formatLyraUpdateNotice("1.0.9", "1.0.10");
		expect(notice).toBe("Update available: v1.0.9 → v1.0.10 · run lyra update");
		const lines = renderLyraIdleLogoLines(fakeTheme, 80, "v1.0.9 · Grok 4.7 medium", notice).map((line) =>
			line.replace(/\x1b\[[0-9;]*m/g, ""),
		);
		expect(lines.at(-2)).toContain("V1.0.9 · GROK 4.7 MEDIUM");
		expect(lines.at(-1)?.trim()).toBe(notice.toUpperCase());
	});
});
