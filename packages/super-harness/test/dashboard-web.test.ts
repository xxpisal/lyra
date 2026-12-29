// Exercise the loopback dashboard over real HTTP, including overlapping lifecycle calls.
import { readFileSync } from "node:fs";
import { get } from "node:http";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DashboardSnapshot } from "../src/dashboard.ts";
import { DashboardServer } from "../src/dashboard-web.ts";

const idle = {
	main: { agent: "Lyra", state: "idle" as const, tool: "", elapsedMs: 0, tools: 0, tokens: 0, cost: 0 },
	workers: [],
	session: { tokens: 0, cost: 0, tools: 0, workers: 0 },
};
const running = {
	main: { agent: "Lyra", state: "running" as const, tool: "grep", elapsedMs: 1200, tools: 2, tokens: 64, cost: 0.02 },
	workers: [
		{
			agent: "</script><img src=x>",
			state: "running" as const,
			tool: "read",
			elapsedMs: 40,
			tools: 1,
			tokens: 12,
			cost: 0.01,
		},
	],
	session: { tokens: 920, cost: 0.125, tools: 18, workers: 4 },
};

describe("DashboardServer", () => {
	const read = vi.fn<() => DashboardSnapshot>();
	const server = new DashboardServer(read);

	afterEach(async () => {
		await server.stop();
		read.mockReset();
	});

	it("serves a nonce-restricted shell without the token or snapshot and reads fresh data on each poll", async () => {
		read.mockReturnValueOnce(running).mockReturnValue(idle);
		const url = new URL(await server.start());
		expect(url.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(url.search).toBe("");
		expect(url.hash).toMatch(/^#[\w-]{43}$/);
		const token = url.hash.slice(1);
		const page = await fetch(url);
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toContain("text/html");
		expect(page.headers.get("cache-control")).toBe("no-store");
		const html = await page.text();
		const policy = page.headers.get("content-security-policy");
		expect(policy).toContain("default-src 'none'");
		expect(policy).toContain("connect-src 'self'");
		expect(policy).toContain("frame-ancestors 'none'");
		expect(policy).toContain(`script-src 'nonce-${html.match(/<script nonce="([^"]+)"/)?.[1]}'`);
		expect(policy).toContain(`style-src 'nonce-${html.match(/<style nonce="([^"]+)"/)?.[1]}'`);
		expect(policy).not.toContain("unsafe-inline");
		expect(html).not.toContain(token);
		expect(html).not.toContain(running.workers[0].agent);
		expect(html).not.toContain(running.main.tool);
		expect(html).not.toContain(String(running.session.cost));
		expect(html).not.toContain("innerHTML");
		expect(html).toContain("textContent");
		expect(html).toContain("/api/dashboard");
		expect(read).not.toHaveBeenCalled();

		const api = new URL("/api/dashboard", url);
		const headers = { Authorization: `Bearer ${token}`, Origin: url.origin };
		for (const expected of [running, idle]) {
			const response = await fetch(api, { headers });
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("content-type")).toContain("application/json");
			expect(response.headers.has("access-control-allow-origin")).toBe(false);
			expect(await response.json()).toEqual(expected);
		}
	});

	it("embeds the same approved Pinwheel in the heading and favicon without allowing network images", async () => {
		const page = await fetch(await server.start());
		const html = await page.text();
		const svg = readFileSync(new URL("../../../.github/assets/lyra-logo.svg", import.meta.url), "utf8").trim();
		const logo = `data:image/svg+xml,${encodeURIComponent(svg)}`;
		expect(html).toContain(`<link rel="icon" type="image/svg+xml" href="${logo}">`);
		expect(html).toContain(`<h1><img src="${logo}" alt="">Lyra session</h1>`);
		expect(page.headers.get("content-security-policy")).toContain("img-src data:;");
		expect(read).not.toHaveBeenCalled();
	});

	it("shows Lyra first even when idle, uses session totals, and clears all metrics on expiry", async () => {
		read.mockReturnValueOnce(idle).mockReturnValue(running);
		const url = new URL(await server.start());
		const html = await (await fetch(url)).text();
		const script = html.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)?.[1];
		if (!script) throw new Error("Missing dashboard script");

		// Run the served poller against the real API, capturing the table and timer without a browser.
		const status = { textContent: "" };
		const totals = Array.from(html.matchAll(/<dd id="(\w+)">/g), ([, id]) => ({ id, textContent: "" }));
		const createRow = () => {
			const cells: { textContent: string }[] = [];
			return {
				cells,
				insertCell() {
					const cell = { textContent: "" };
					cells.push(cell);
					return cell;
				},
			};
		};
		let rows: string[][] = [];
		const body = {
			replaceChildren(...children: ReturnType<typeof createRow>[]) {
				rows = children.map((row) => row.cells.map((cell) => cell.textContent));
			},
		};
		const timer = vi.fn<(poll: () => Promise<void>, delay: number) => void>();
		const request = vi.fn((path: string, options: RequestInit) => fetch(new URL(path, url), options));
		await runInNewContext(script, {
			location: url,
			fetch: request,
			setTimeout: timer,
			document: {
				querySelector: (selector: string) => (selector === "tbody" ? body : status),
				querySelectorAll: () => totals,
				createElement: createRow,
			},
		});
		expect(rows).toEqual([["Lyra · Main", "idle", "—", "0.0s", "0", "0", "$0.0000"]]);
		expect(status.textContent).toMatch(/^Live/);
		expect(totals.map((field) => field.textContent)).toEqual(["0", "$0.0000", "0", "0"]);
		expect(timer).toHaveBeenCalledWith(expect.any(Function), 2000);

		await timer.mock.calls[0][0]();
		expect(rows).toEqual([
			["Lyra · Main", "running", "grep", "1.2s", "2", "64", "$0.0200"],
			[running.workers[0].agent, "running", "read", "0.0s", "1", "12", "$0.0100"],
		]);
		expect(totals.map((field) => field.textContent)).toEqual(["920", "$0.1250", "18", "4"]);

		request.mockResolvedValueOnce(new Response(null, { status: 401 }));
		await timer.mock.calls[1][0]();
		expect(rows).toEqual([]);
		expect(totals.map((field) => field.textContent)).toEqual(["—", "—", "—", "—"]);
		expect(status.textContent).toContain("/dashboard web");
		expect(timer).toHaveBeenCalledTimes(2);
	});

	it("rejects unauthorized, cross-origin, misdirected and non-GET requests before reading", async () => {
		const url = new URL(await server.start());
		const api = new URL("/api/dashboard", url);
		const headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
		expect((await fetch(api)).status).toBe(401);
		expect((await fetch(api, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
		expect((await fetch(`${api}?token=${url.hash.slice(1)}`)).status).toBe(404);
		expect((await fetch(api, { headers, method: "POST" })).status).toBe(405);
		expect((await fetch(api, { headers, method: "OPTIONS" })).status).toBe(405);
		for (const origin of ["null", "https://example.org", "http://127.0.0.1:1"]) {
			const denied = await fetch(api, { headers: { ...headers, Origin: origin } });
			expect(denied.status).toBe(403);
			expect(denied.headers.has("access-control-allow-origin")).toBe(false);
			expect(denied.headers.get("cache-control")).toBe("no-store");
		}
		// Fetch controls Host itself, so use the HTTP client for the rebinding case.
		const status = await new Promise<number | undefined>((resolve, reject) => {
			get(api, { headers: { ...headers, Host: `example.org:${url.port}` } }, (res) => {
				res.resume();
				resolve(res.statusCode);
			}).on("error", reject);
		});
		expect(status).toBe(403);
		expect(read).not.toHaveBeenCalled();
	});

	it("keeps read failures private and allows the next poll", async () => {
		read
			.mockImplementationOnce(() => {
				throw new Error("private detail");
			})
			.mockReturnValue(idle);
		const url = new URL(await server.start());
		const api = new URL("/api/dashboard", url);
		const headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
		const failed = await fetch(api, { headers });
		expect(failed.status).toBe(500);
		expect(await failed.text()).not.toContain("private detail");
		expect(await (await fetch(api, { headers })).json()).toEqual(idle);
	});

	it("orders racing starts and stops, closes listeners and rotates the token on restart", async () => {
		await server.stop();
		const [first, same] = await Promise.all([server.start(), server.start(), server.stop(), server.stop()]);
		expect(first).toBe(same);
		await expect(fetch(first)).rejects.toThrow();

		const [second, , third] = await Promise.all([server.start(), server.stop(), server.start()]);
		expect(await server.start()).toBe(third);
		const current = new URL(third);
		expect(current.hash).not.toBe(new URL(second).hash);
		const api = new URL("/api/dashboard", current);
		const old = { Authorization: `Bearer ${new URL(second).hash.slice(1)}` };
		expect((await fetch(api, { headers: old })).status).toBe(401);
		expect((await fetch(third)).status).toBe(200);
		await server.stop();
		await expect(fetch(third)).rejects.toThrow();
	});
});
