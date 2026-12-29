// Read-only loopback dashboard. Only the browser fragment and authenticated polls carry the session token.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export class DashboardServer {
	private readonly read: () => unknown;
	private running?: { server: Server; url: string };
	private pending = Promise.resolve();

	constructor(read: () => unknown) {
		this.read = read;
	}

	start(): Promise<string> {
		return this.enqueue(async () => {
			if (this.running) return this.running.url;
			const token = randomBytes(32).toString("base64url");
			const server = createServer((req, res) => respond(req, res, token, this.read));
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close();
				throw new Error("Dashboard did not bind to TCP");
			}
			const url = `http://127.0.0.1:${address.port}/#${token}`;
			this.running = { server, url };
			return url;
		});
	}

	stop(): Promise<void> {
		return this.enqueue(async () => {
			if (!this.running) return;
			const { server } = this.running;
			this.running = undefined;
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
				server.closeAllConnections();
			});
		});
	}

	// Closing before listen completes can leave a live socket. Serialize transitions even after a failed bind.
	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.pending.then(operation);
		this.pending = result.then(
			() => {},
			() => {},
		);
		return result;
	}
}

function respond(req: IncomingMessage, res: ServerResponse, token: string, read: () => unknown): void {
	res.setHeader("Cache-Control", "no-store");
	res.setHeader("Referrer-Policy", "no-referrer");
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
	const host = `127.0.0.1:${req.socket.localPort}`;
	const { origin } = req.headers;
	if (
		req.headers.host !== host ||
		req.headersDistinct.host?.length !== 1 ||
		(origin !== undefined && origin !== `http://${host}`)
	) {
		res.writeHead(403).end();
	} else if (req.method !== "GET") {
		res.writeHead(405, { Allow: "GET" }).end();
	} else if (req.url === "/") {
		const nonce = randomBytes(16).toString("base64");
		res.setHeader("Content-Security-Policy", [
			"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; " +
				`connect-src 'self'; img-src data:; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'`,
		]);
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page(nonce));
	} else if (req.url !== "/api/dashboard") {
		res.writeHead(404).end();
	} else if (req.headers.authorization !== `Bearer ${token}` || req.headersDistinct.authorization?.length !== 1) {
		res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
	} else {
		try {
			const body = JSON.stringify(read() ?? null);
			res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(body);
		} catch {
			res.writeHead(500).end();
		}
	}
}

// Embed Pinwheel #13 so installed builds need neither a checkout nor an image endpoint.
const pinwheel = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96" role="img" aria-label="Lyra Pinwheel">
  <defs>
    <linearGradient id="g" gradientUnits="userSpaceOnUse" x1="20" y1="8" x2="70" y2="88">
      <stop stop-color="#a3ffdf"/>
      <stop offset="1" stop-color="#009ab8"/>
    </linearGradient>
  </defs>
  <g fill="url(#g)"><g transform="translate(-7 -7) scale(1.1458)"><g transform="rotate(0 48 48)"><path d="M48 40C75 24 91 60 54 85C77 60 66 36 48 40Z"/></g>
<g transform="rotate(120 48 48)"><path d="M48 40C75 24 91 60 54 85C77 60 66 36 48 40Z"/></g>
<g transform="rotate(240 48 48)"><path d="M48 40C75 24 91 60 54 85C77 60 66 36 48 40Z"/></g><path transform="translate(48 48) scale(0.9)" d="M0-10Q1-1 10 0Q1 1 0 10Q-1 1-10 0Q-1-1 0-10Z"/></g></g>
</svg>`;
const logoUrl = `data:image/svg+xml,${encodeURIComponent(pinwheel)}`;

function page(nonce: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lyra session</title>
<link rel="icon" type="image/svg+xml" href="${logoUrl}">
<style nonce="${nonce}">
body { color-scheme: dark; margin: 5vw auto; padding: 0 1rem; max-width: 68rem; background: #10141b; color: #eef3fa; font: 1rem system-ui; font-variant-numeric: tabular-nums; }
header { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: .5rem; }
h1 { margin: 0; font-size: 1.5rem; }
h1 img { width: 1.5em; height: 1.5em; vertical-align: middle; margin-right: .5rem; }
p, dt, th { margin: 0; color: #b4c2d3; font-size: .875rem; font-weight: 500; }
dl { display: grid; grid-template-columns: repeat(4, 1fr); gap: 1rem; margin: 1.5rem 0; padding: 1rem; background: #1a222d; border-radius: .5rem; }
dd { margin: .25rem 0 0; font-size: 1.25rem; font-weight: 600; overflow-wrap: anywhere; }
@media (max-width: 40rem) { dl { grid-template-columns: repeat(2, 1fr); } }
.table { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; white-space: nowrap; }
th, td { padding: .75rem; border-bottom: 1px solid #33404e; text-align: right; }
:is(th, td):nth-child(-n+3) { text-align: left; }
tbody tr:first-child td:first-child { color: #8bdecc; font-weight: 600; }
</style>
</head>
<body>
<header><h1><img src="${logoUrl}" alt="">Lyra session</h1><p role="status">Connecting…</p></header>
<dl aria-label="Session totals">
<div><dt>Tokens</dt><dd id="tokens">—</dd></div>
<div><dt>Cost</dt><dd id="cost">—</dd></div>
<div><dt>Tools</dt><dd id="tools">—</dd></div>
<div><dt>Workers</dt><dd id="workers">—</dd></div>
</dl>
<div class="table"><table>
<thead><tr><th>Agent</th><th>State</th><th>Tool</th><th>Elapsed</th><th>Tools</th><th>Tokens</th><th>Cost</th></tr></thead>
<tbody></tbody>
</table></div>
<script nonce="${nonce}">
const token = location.hash.slice(1);
const statusLine = document.querySelector('p');
const rows = document.querySelector('tbody');
const totals = document.querySelectorAll('dd');
const cost = value => '$' + value.toFixed(4);
async function poll() {
  try {
    const response = await fetch('/api/dashboard', {
      headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', mode: 'same-origin', redirect: 'error'
    });
    if (response.status === 401) {
      rows.replaceChildren();
      for (const field of totals) field.textContent = '—';
      statusLine.textContent = 'Open the latest link from /dashboard web.';
      return;
    }
    if (!response.ok) throw new Error();
    const { main, workers, session } = await response.json();
    rows.replaceChildren(...[main, ...workers].map((worker, index) => {
      const row = document.createElement('tr');
      const agent = index === 0 ? worker.agent + ' · Main' : worker.agent;
      const cells = [agent, worker.state, worker.tool || '—', (worker.elapsedMs / 1000).toFixed(1) + 's',
        worker.tools.toLocaleString(), worker.tokens.toLocaleString(), cost(worker.cost)];
      for (const value of cells) row.insertCell().textContent = value;
      return row;
    }));
    for (const field of totals) {
      field.textContent = field.id === 'cost' ? cost(session.cost) : session[field.id].toLocaleString();
    }
    statusLine.textContent = 'Live · ' + new Date().toLocaleTimeString();
  } catch {
    statusLine.textContent = 'Disconnected · retrying';
  }
  setTimeout(poll, 2000);
}
if (token) poll();
else statusLine.textContent = 'Open the link from /dashboard web.';
</script>
</body>
</html>`;
}
