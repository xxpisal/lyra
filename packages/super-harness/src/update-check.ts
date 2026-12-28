// Non-blocking GitHub release check for the interactive idle screen.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const LYRA_UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
export const LYRA_UPDATE_CHECK_TIMEOUT_MS = 2500;
const LATEST_RELEASE_URL = "https://api.github.com/repos/xxpisal/lyra/releases/latest";

export interface LyraUpdateCheckCache {
	latestVersion: string;
	checkedAt: number;
}

export interface LyraUpdateCheckOptions {
	cachePath?: string;
	fetchFn?: typeof fetch;
	now?: () => number;
	timeoutMs?: number;
	ttlMs?: number;
}

export function lyraUpdateCheckPath(): string {
	return join(homedir(), ".lyra", "update-check.json");
}

export function isLyraUpdateCheckDisabled(): boolean {
	return process.env.LYRA_NO_UPDATE_CHECK === "1";
}

/** Interactive TUI only; print, json, rpc, and factory stay quiet. */
export function shouldRunLyraUpdateCheck(mode: string): boolean {
	return mode === "tui" && !isLyraUpdateCheckDisabled();
}

export function normalizeLyraVersion(version: string): string {
	return version.trim().replace(/^v/i, "");
}

function parseSemver(version: string): [number, number, number] | undefined {
	const match = /^(\d+)\.(\d+)\.(\d+)/.exec(normalizeLyraVersion(version));
	if (!match) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compare dotted versions after stripping a leading `v`. Unreadable values compare equal. */
export function compareLyraVersions(left: string, right: string): number {
	const a = parseSemver(left);
	const b = parseSemver(right);
	if (!a || !b) return 0;
	for (let i = 0; i < 3; i++) {
		const delta = a[i] - b[i];
		if (delta !== 0) return delta;
	}
	return 0;
}

export function isNewerLyraVersion(latest: string, current: string): boolean {
	return compareLyraVersions(latest, current) > 0;
}

export function formatLyraUpdateNotice(current: string, latest: string): string {
	return `Update available: v${normalizeLyraVersion(current)} → v${normalizeLyraVersion(latest)} · run lyra update`;
}

function readCache(path: string): LyraUpdateCheckCache | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
		if (!parsed || typeof parsed !== "object") return undefined;
		const latestVersion = (parsed as { latestVersion?: unknown }).latestVersion;
		const checkedAt = (parsed as { checkedAt?: unknown }).checkedAt;
		if (typeof latestVersion !== "string" || latestVersion.trim() === "") return undefined;
		if (typeof checkedAt !== "number" || !Number.isFinite(checkedAt)) return undefined;
		return { latestVersion: normalizeLyraVersion(latestVersion), checkedAt };
	} catch {
		return undefined;
	}
}

function writeCache(path: string, cache: LyraUpdateCheckCache): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(cache)}\n`, "utf-8");
}

function isFresh(cache: LyraUpdateCheckCache, now: number, ttlMs: number): boolean {
	return now - cache.checkedAt < ttlMs && now >= cache.checkedAt;
}

/** Last known latest version when the cache is still inside the TTL. */
export function readFreshCachedLyraVersion(options: LyraUpdateCheckOptions = {}): string | undefined {
	if (isLyraUpdateCheckDisabled()) return undefined;
	const cache = readCache(options.cachePath ?? lyraUpdateCheckPath());
	if (!cache) return undefined;
	const now = (options.now ?? Date.now)();
	const ttlMs = options.ttlMs ?? LYRA_UPDATE_CHECK_TTL_MS;
	return isFresh(cache, now, ttlMs) ? cache.latestVersion : undefined;
}

async function fetchLatestReleaseTag(options: LyraUpdateCheckOptions): Promise<string | undefined> {
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const timeoutMs = options.timeoutMs ?? LYRA_UPDATE_CHECK_TIMEOUT_MS;
	const response = await fetchFn(LATEST_RELEASE_URL, {
		headers: {
			Accept: "application/vnd.github+json",
			"User-Agent": "lyra-update-check",
		},
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) return undefined;
	const body = (await response.json()) as unknown;
	if (!body || typeof body !== "object") return undefined;
	const tag = (body as { tag_name?: unknown }).tag_name;
	if (typeof tag !== "string" || tag.trim() === "") return undefined;
	return normalizeLyraVersion(tag);
}

/**
 * Return the latest GitHub Release version, using a 6-hour local cache.
 * Network errors, timeouts, and rate limits fail silently.
 */
export async function checkLatestLyraRelease(options: LyraUpdateCheckOptions = {}): Promise<string | undefined> {
	if (isLyraUpdateCheckDisabled()) return undefined;
	const cachePath = options.cachePath ?? lyraUpdateCheckPath();
	const now = (options.now ?? Date.now)();
	const ttlMs = options.ttlMs ?? LYRA_UPDATE_CHECK_TTL_MS;
	const cached = readCache(cachePath);
	if (cached && isFresh(cached, now, ttlMs)) return cached.latestVersion;

	try {
		const latest = await fetchLatestReleaseTag(options);
		if (!latest) return cached?.latestVersion;
		try {
			writeCache(cachePath, { latestVersion: latest, checkedAt: now });
		} catch {
			// Cache is best-effort; the notice can still use this session's result.
		}
		return latest;
	} catch {
		return cached?.latestVersion;
	}
}
