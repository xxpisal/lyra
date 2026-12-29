// Run independent reference submissions through the same sandbox and private checks as both trial modes.
import { describe, expect, it } from "vitest";
import { createWorkspace, tasks, tasksForSuite } from "../src/benchmark/tasks.ts";
import type { Workspace } from "../src/benchmark/types.ts";

const references: Record<string, string> = {
	"columns.js": `function columns(line) {
  let quoted = false, count = 1;
  for (const c of line) {
    if (c === '"') quoted = !quoted;
    if (!quoted && c === ',') count++;
  }
  return count;
}`,
	"port.js": `function port(s) { return /^\\d+$/.test(s) && +s > 0 && +s <= 65535 ? +s : -1; }`,
	"seconds.js": `function seconds(s) {
  if (/^\\d+$/.test(s)) return +s;
  if (!/^(?:\\d+[hms])+$/.test(s)) return -1;
  let total = 0;
  for (const [,n,unit] of s.matchAll(/(\\d+)([hms])/g)) total += n * ({h:3600,m:60,s:1})[unit];
  return total;
}`,
	"errorCount.js": `function errorCount(log) {
  let count = 0;
  for (const line of log.split('\\n')) {
    try { if (JSON.parse(line)?.level === 'error') count++; } catch {}
  }
  return count;
}`,
	"bodySize.js": `function bodySize(headers) {
  let size = -1;
  for (const line of headers.split(/\\r?\\n/)) {
    if (!/^content-length:/i.test(line)) continue;
    const s = line.slice(15).trim();
    if (!/^\\d+$/.test(s) || (size !== -1 && +s !== size)) return -1;
    size = +s;
  }
  return size;
}`,
	"byteLength.js": `function byteLength(value) {
  let bytes = 0;
  for (const c of value) {
    const n = c.codePointAt(0);
    bytes += n < 128 ? 1 : n < 2048 ? 2 : n < 65536 ? 3 : 4;
  }
  return bytes;
}`,
	"page.js": `function page(query) {
  let current = 1;
  for (const part of query.split('&')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    try {
      const value = decodeURIComponent(part.slice(i+1));
      if (decodeURIComponent(part.slice(0,i)) === 'page' && /^\\d+$/.test(value) && +value > 0 && +value <= 999) current = +value;
    } catch {}
  }
  return current;
}`,
	"workers.js": `function workers(config) {
  let active = true, n = 2;
  for (const raw of config.split('\\n')) {
    const line = raw.split('#')[0].trim();
    if (/^\\[.+\\]$/.test(line)) active = line === '[server]';
    const match = /^workers\\s*=\\s*([1-8])$/.exec(line);
    if (active && match) n = +match[1];
  }
  return n;
}`,
	"validDate.js": `function validDate(s) {
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(s)) return 0;
  const [y,m,d] = s.split('-').map(Number);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  return Number(y > 0 && d > 0 && d <= [0,31,leap ? 29 : 28,31,30,31,30,31,31,30,31,30,31][m]);
}`,
	"depth.js": `function depth(path) {
  let n = 0;
  for (const item of path.split('/')) {
    if (!item || item === '.') continue;
    n += item === '..' ? -1 : 1;
    if (n < 0) return -1;
  }
  return n;
}`,
	"balance.js": `function balance(entries) {
  const accounts = new Map();
  let sum = 0;
  for (const [account, id, amount] of entries) {
    if (!accounts.has(account)) accounts.set(account, new Set());
    const seen = accounts.get(account);
    if (!seen.has(id)) sum += amount;
    seen.add(id);
  }
  return sum;
}`,
	"accepted.js": `function accepted(requests) {
  const accepted = [];
  for (const [t,id] of requests) {
    if (accepted.filter(([s,k]) => k === id && s > t-10).length < 2) accepted.push([t,id]);
  }
  return accepted.length;
}`,
	"misses.js": `function misses(accesses) {
  const cache = new Set();
  let n = 0;
  for (const [key] of accesses) {
    if (!cache.delete(key)) n++;
    cache.add(key);
    if (cache.size > 2) cache.delete(cache.values().next().value);
  }
  return n;
}`,
	"nextJob.js": `function nextJob(events) {
  const jobs = new Map();
  for (const [op,id,p] of events) { jobs.delete(id); if (op) jobs.set(id,p); }
  return [...jobs].sort((a,b) => b[1]-a[1])[0]?.[0] ?? -1;
}`,
	"committed.js": `function committed(log) {
  let n = 0;
  const saves = [];
  for (const [op,d] of log) {
    if (!op) n += d;
    if (op === 1) saves.push(n);
    if (op === 2) saves.pop();
    if (op === 3) n = saves.pop();
  }
  return saves[0] ?? n;
}`,
	"online.js": `function online(events) {
  const active = new Map();
  let n = 0;
  for (const [t,id,open] of events) {
    if (open && !active.has(id)) active.set(id,t);
    if (!open && active.has(id)) { n += t - active.get(id); active.delete(id); }
  }
  return n;
}`,
	"liveCount.js": `function liveCount(updates) {
  const live = new Map();
  for (const [id,v,p] of updates) {
    const old = live.get(id);
    if (!old || v > old[0] || (v === old[0] && !p)) live.set(id,[v,p]);
  }
  return [...live.values()].filter(([,p]) => p).length;
}`,
	"attempts.js": `function attempts(requests) {
  let until = -Infinity, failed = 0, n = 0;
  for (const [t,ok] of requests) {
    if (t < until) continue;
    n++;
    failed = ok ? 0 : failed + 1;
    if (failed === 2) { failed = 0; until = t + 5; }
  }
  return n;
}`,
	"counter.js": `function counter(commands) {
  const active = [], redo = [];
  for (const [op,n] of commands) {
    if (op === 1) { active.push(n); redo.length = 0; }
    if (op === 2 && active.length) redo.push(active.pop());
    if (op === 3 && redo.length) active.push(redo.pop());
  }
  return active.reduce((sum,n) => sum+n,0);
}`,
	"fulfilled.js": `function fulfilled(events) {
  let stock = new Map(), count = 0;
  for (const row of events) {
    const next = new Map(stock);
    for (let i = 1; i < row.length; i += 2) {
      next.set(row[i], (next.get(row[i]) ?? 0) + (row[0] ? -1 : 1) * row[i+1]);
    }
    if ([...next.values()].some(q => q < 0)) continue;
    stock = next;
    count += row[0];
  }
  return count;
}`,
	"buildTime.js": `function buildTime(jobs) {
  const done = new Map();
  while (done.size < jobs.length) {
    const old = done.size;
    jobs.forEach(([duration,...deps], i) => {
      if (deps.every(id => done.has(id))) done.set(i, duration + Math.max(0,...deps.map(id => done.get(id))));
    });
    if (old === done.size) return -1;
  }
  return Math.max(0,...done.values());
}`,
	"destination.js": `function destination([[key],...rules]) {
  let best = -1, width = -1;
  for (const [prefix,n,id] of rules) {
    if (n > width && (key >> (8-n)) === (prefix >> (8-n))) { width = n; best = id; }
  }
  return best;
}`,
	"nextId.js": `function nextId([[t,id],...rows]) {
  return rows.filter(([s,k]) => s < t || (s === t && k < id)).sort(([a,b],[x,y]) => x-a || y-b)[0]?.[1] ?? -1;
}`,
	"p95.js": `function p95(buckets) {
  let rank = Math.ceil(buckets.reduce((n,[,c]) => n+c,0) * 95 / 100);
  if (!rank) return -1;
  for (const [ms,c] of [...buckets].sort(([a],[b]) => a-b)) if ((rank -= c) <= 0) return ms;
}`,
	"frames.js": `function frames(chunks) {
  const bytes = chunks.flat();
  let count = 0, i = 0;
  while (i < bytes.length) { i += 1 + bytes[i]; if (i <= bytes.length) count++; }
  return count;
}`,
	"pick.js": `function pick(rows) {
  let best = 0;
  rows.forEach(([major,minor,patch,stable], i) => {
    const [a,b,c] = rows[best];
    if (stable && major === a && (minor > b || (minor === b && patch > c))) best = i;
  });
  return best || -1;
}`,
	"delay.js": `function delay(responses) {
  let n = 0;
  for (const [i,[code,header]] of responses.slice(0,-1).entries()) {
    if (code !== 429 && (code < 500 || code > 599)) break;
    n += Math.max(header, Math.min(8,2**i));
  }
  return n;
}`,
	"layout.js": `function layout(fields) {
  let n = 0, max = 1;
  for (const [size,a] of fields) { n = Math.ceil(n/a)*a + size; max = Math.max(max,a); }
  return Math.ceil(n/max)*max;
}`,
	"completion.js": `function completion(jobs) {
  const free = [0,0];
  for (const [a,d] of jobs) { free.sort((a,b)=>a-b); free[0] = Math.max(free[0],a)+d; }
  return Math.max(...free);
}`,
	"networks.js": `function networks([[n],...links]) {
  let labels = Array.from({length:n},(_,i) => i);
  for (const [a,b] of links) labels = labels.map(k => k === labels[a] ? labels[b] : k);
  return new Set(labels).size;
}`,
	"dispatch.js": `function dispatch(rows) { return rows.find(([,on,n,cap]) => on && n < cap)?.[0] ?? -1; }`,
	"alerts.js": `function alerts(events) { return events.reduce((n,[s,m,e]) => n + (m ? 0 : Number(s>=3)+e),0); }`,
	"expired.js": `function localNow() { return 100; }
function expired(deadlines, clock=localNow) { const now = clock(); return deadlines.filter(t=>t<=now).length; }`,
	"apply.js": `function apply(deltas,notify) {
  let n = 0;
  for (const d of deltas) { n += d; if (d) notify?.(n); }
  return n;
}`,
	"first.js": `function first(keys,read) {
  for (const key of keys) { try { const n = read(key); if (n !== null) return n; } catch {} }
  return -1;
}`,
	"purgeable.js": `function purgeable(records) {
  return records.filter(([age,tier,hold]) => !hold && age >= [7,90][tier]).length;
}`,
	"invoice.js": `function invoice(items) {
  return items.reduce((sum,[plan,n]) => sum + (plan === 1 ? 4*n : n ? Math.max(8,Math.min(n-5,10)*3+Math.max(n-15,0)) : 0), 0);
}`,
	"pack.js": "function pack(n) { return n >= 0 ? 2*n : -2*n-1; }",
	"unpack.js": "function unpack(n) { return n % 2 ? -(n+1)/2 : n/2; }",
	"grant.js": "function add(mask, flag) { return mask | flag; }",
	"revoke.js": "function remove(mask, flag) { return mask & ~flag; }",
	"pages.js": "function pages(n,size) { return Math.ceil(n/size); }",
	"start.js":
		"function start(n,size,page) { const offset = (page-1)*size; return offset < 0 || offset >= n ? -1 : offset; }",
};

const expanded = tasksForSuite("engineering-50-v1");
const additions = expanded.slice(tasks.length);

async function tool(ws: Workspace, name: string, args: Record<string, string> = {}) {
	const selected = ws.tools.find((entry) => entry.name === name)!;
	// In-memory tools never use the host session.
	const ctx = {} as Parameters<typeof selected.execute>[4];
	const result = await selected.execute("test", args, undefined, undefined, ctx);
	const block = result.content[0];
	if (block.type !== "text") throw new Error("Expected text");
	return block.text;
}

describe("expanded engineering fixtures", () => {
	it("preserves the default ten and publishes 40 more distinct, container-compatible tasks", () => {
		expect(tasksForSuite("engineering-v1")).toBe(tasks);
		expect(tasks).toHaveLength(10);
		expect(expanded.slice(0, 10)).toEqual(tasks);
		expect(additions).toHaveLength(40);
		expect(new Set(expanded.map(({ id }) => id)).size).toBe(50);
		expect(new Set(expanded.map(({ prompt }) => prompt)).size).toBe(50);
		for (const task of additions) {
			expect(Object.keys(task).sort()).toEqual(["files", "id", "prompt"]);
			for (const [path, content] of Object.entries(task.files)) {
				expect(path).toMatch(/^[\w-][\w.-]{0,79}$/);
				expect(content.length).toBeLessThanOrEqual(4096);
			}
		}
	});

	it.each(additions)("$id rejects starter, accepts reference and flags removed behavior", async (task) => {
		const ws = createWorkspace(task);
		expect(await ws.grade()).toEqual({ passed: false, regression: false });
		const paths = Object.keys(task.files).filter((path) => path.endsWith(".js"));
		for (const path of paths) await tool(ws, "write", { path, content: references[path] });
		expect(await ws.grade()).toEqual({ passed: true, regression: false });
		await tool(ws, "write", { path: paths[0], content: "" });
		expect(await ws.grade()).toEqual({ passed: false, regression: true });
	});

	it("keeps hidden cases private and rejects a patch tailored to the visible text example", async () => {
		const ws = createWorkspace(additions.find(({ id }) => id === "validation-port")!);
		await tool(ws, "write", {
			path: "port.js",
			content: `function port(s) { return s === "443/tcp" ? -1 : parseInt(s,10); }`,
		});
		expect(await tool(ws, "test")).toBe('port.js: "443/tcp" expected -1: PASS');
		expect(await ws.grade()).toEqual({ passed: false, regression: false });
	});
});
