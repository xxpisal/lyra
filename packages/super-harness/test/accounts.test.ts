// Account selection and token rotation across isolated sessions, without a live login.
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexAccounts } from "../src/accounts.ts";

vi.mock("../src/codex-provider.ts", () => ({ pooledCodexProvider: vi.fn() }));
vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: vi.fn() }));

function token(accountId: string, expires = Date.now() + 3600000): OAuthCredential {
	return { type: "oauth", accountId, access: `access-${accountId}`, refresh: `refresh-${accountId}`, expires };
}

describe("CodexAccounts", () => {
	let root: string;
	let dir: string;
	let file: string;
	let oauth: OAuthAuth;
	let pool: CodexAccounts;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "lyra-accounts-"));
		dir = join(root, "lyra-accounts");
		file = join(dir, "codex.json");
		oauth = { name: "test", login: vi.fn(), refresh: vi.fn(), toAuth: vi.fn() };
		pool = new CodexAccounts(root, oauth);
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it("keeps aliases stable on re-login and lists no credentials", async () => {
		expect(pool.enabled()).toBe(false);
		await expect(pool.add({ ...token("secret"), accountId: undefined })).rejects.toThrow("Invalid Codex login");
		await pool.add(token("secret"), "work");
		const replacement = { ...token("secret"), access: "replacement" };
		await expect(pool.add(replacement, "other")).rejects.toThrow("existing alias");
		await pool.add(replacement);
		expect(pool.list()).toContain("* work rank 1");
		expect(pool.list()).not.toMatch(/secret|replacement/);
		expect(await pool.choose(new Set())).toEqual(replacement);
		await expect(pool.add(token("other"), "work")).rejects.toThrow("duplicate");
		await pool.configure("remove", "work");
		expect(pool.enabled()).toBe(false);
	});

	it("recovers a stale lock after a crashed writer", async () => {
		await pool.add(token("a"));
		mkdirSync(`${file}.lock`);
		utimesSync(`${file}.lock`, 1, 1);
		await pool.configure("auto", "on");
		expect(pool.list()).toContain("auto on");
	});

	it("respects manual selection, cooldowns, priority and tried identities", async () => {
		for (const name of ["a", "b", "c"]) await pool.add(token(name), name);
		await pool.configure("priority", "c", "0");
		await pool.limited("a", Date.now() + 60000);
		await pool.limited("a", 0);
		const tried = new Set<string>();
		await expect(pool.choose(tried)).rejects.toThrow("account paused");
		await pool.configure("auto", "on");
		expect((await pool.choose(tried)).accountId).toBe("c");
		expect((await pool.choose(tried)).accountId).toBe("b");
		await expect(pool.choose(tried)).rejects.toThrow("pool paused");
		await pool.configure("auto", "off");
		await pool.configure("switch", "c");
		expect((await pool.choose(new Set())).accountId).toBe("c");
	});

	it("refreshes once under contention and persists the rotated canonical credential", async () => {
		const old = token("a", Date.now() + 1000);
		const next = { ...token("a"), refresh: "rotated" };
		await pool.add(old);
		vi.mocked(oauth.refresh).mockResolvedValue(next);
		const other = new CodexAccounts(root, oauth);
		expect(await Promise.all([pool.choose(new Set()), other.choose(new Set())])).toEqual([next, next]);
		expect(oauth.refresh).toHaveBeenCalledExactlyOnceWith(old, expect.any(AbortSignal));
		expect(await other.choose(new Set())).toEqual(next);
	});

	it("rejects failed, expired or cross-account refresh without leaking or replacing tokens", async () => {
		await pool.add(token("a", 0));
		const original = readFileSync(file, "utf8");
		vi.mocked(oauth.refresh)
			.mockRejectedValueOnce(new Error("refresh-secret"))
			.mockResolvedValueOnce(token("a", 0))
			.mockResolvedValueOnce(token("b"));
		const tried = new Set<string>();
		for (let i = 0; i < 3; i++)
			await expect(pool.choose(tried)).rejects.toThrow(
				/^Codex account unavailable\. Check \/accounts or sign in again with \/accounts add\.$/,
			);
		expect(tried.size).toBe(0);
		expect(readFileSync(file, "utf8")).toBe(original);
	});

	it("persists a rotated token but does not hand it out after cancellation", async () => {
		const controller = new AbortController();
		const next = token("a");
		await pool.add(token("a", 0));
		vi.mocked(oauth.refresh).mockImplementationOnce(async () => {
			controller.abort();
			return next;
		});
		const tried = new Set<string>();
		await expect(pool.choose(tried, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
		expect(tried.size).toBe(0);
		expect(await pool.choose(tried)).toEqual(next);
	});

	it("redacts malformed JSON and refuses to overwrite it", async () => {
		await pool.add(token("a"));
		writeFileSync(file, "secret-fragment");
		await expect(pool.choose(new Set())).rejects.toThrow(/^Unreadable account storage$/);
		await expect(pool.add(token("b"))).rejects.toThrow("Unreadable");
		expect(readFileSync(file, "utf8")).toBe("secret-fragment");
	});

	it.skipIf(process.platform === "win32")("requires private permissions and refuses symlinks", async () => {
		await pool.add(token("a"));
		expect(lstatSync(dir).mode & 0o777).toBe(0o700);
		expect(lstatSync(file).mode & 0o777).toBe(0o600);
		chmodSync(dir, 0o755);
		await expect(pool.choose(new Set())).rejects.toThrow("Unsafe");
		chmodSync(dir, 0o700);
		chmodSync(file, 0o644);
		await expect(pool.add(token("b"))).rejects.toThrow("Unsafe");
		chmodSync(file, 0o600);
		renameSync(file, `${file}.real`);
		symlinkSync(`${file}.real`, file);
		expect(() => pool.enabled()).toThrow("Unsafe");
	});
});
