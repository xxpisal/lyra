// Additional engineering-50-v1 scenarios. Only the starter files and prompt leave the driver.
import type { Fixture, Script } from "./tasks.ts";

type Scenario = Omit<Script, "path"> & {
	id: string;
	prompt: string;
	source: string;
	notes?: Record<string, string>;
};

function fixture({ id, prompt, source, notes, ...script }: Scenario): Fixture {
	const path = `${script.name}.js`;
	return { kind: "scripts", id, prompt, files: { [path]: source, ...notes }, scripts: [{ ...script, path }] };
}

function rows(expected: number, ...input: number[][]): Script["example"] {
	return [input, expected];
}

// The shared sandbox transports numeric rows. Reconstruct the original UTF-16 string inside QuickJS.
function text(expected: number, input: string): Script["example"] {
	return [[input.split("").map((unit) => unit.charCodeAt(0))], expected, input];
}

const parsing: Scenario[] = [
	{
		id: "parser-csv",
		prompt:
			"Fix columns(line) to count fields in one valid CSV record. Quoted fields may contain commas and doubled quotes. Include empty fields, even trailing ones.",
		name: "columns",
		source: `function columns(line) { return line.split(',').length; }`,
		example: text(2, 'a,"b,c"'),
		goals: [text(4, '"a,""b,c""",,z,'), text(1, '",,,"'), text(3, '"x,y","a,b",c')],
		preserve: [text(1, ""), text(4, "a,,c,")],
	},
	{
		id: "validation-port",
		prompt:
			"Harden port(value) for a config loader. Accept only one or more ASCII decimal digits, value 1 through 65535 inclusive, leading zeros allowed. Return -1 for anything else.",
		name: "port",
		source: `function port(value) { return Number.parseInt(value, 10); }`,
		example: text(-1, "443/tcp"),
		goals: [text(-1, ""), text(-1, "0"), text(-1, "65536"), text(-1, " 80"), text(-1, "+2"), text(-1, "3\n")],
		preserve: [text(1, "0001"), text(65535, "65535"), text(8080, "8080")],
	},
	{
		id: "migration-duration",
		prompt:
			"Extend seconds(value) to parse concatenated positive or zero integer chunks with h, m, s units, summing repeated units. Preserve bare whole seconds (digits only). Return -1 on empty or partial parses, signs, spaces or fractions.",
		name: "seconds",
		source: `function seconds(value) { return Number(value); }`,
		example: text(5400, "1h30m"),
		goals: [
			text(127, "5s2m2s"),
			text(0, "0h"),
			text(-1, ""),
			text(-1, "2h3"),
			text(-1, "-1m"),
			text(-1, "1.5s"),
			text(-1, "1 h"),
		],
		preserve: [text(0, "0"), text(120, "0120")],
	},
	{
		id: "log-recovery",
		prompt:
			"Fix errorCount(log) for newline-delimited JSON. Count records with a top-level level exactly 'error'. Skip malformed lines, nulls and unrelated values and continue.",
		name: "errorCount",
		source: `function errorCount(log) { return log.split('\\n').filter(line => JSON.parse(line).level === 'error').length; }`,
		example: text(1, 'bad\n{"level":"error"}'),
		goals: [
			text(2, '{"level":"error"}\r\nnull\n\n{"level": "error"}'),
			text(0, '[]\n{"nested":{"level":"error"}}\nbad'),
			text(0, ""),
		],
		preserve: [text(1, '{"level":"warn"}\n{"level":"error"}'), text(0, '{"level":"ERROR"}')],
	},
	{
		id: "protocol-content-length",
		prompt:
			"Fix bodySize(headers) for LF or CRLF header lines. Content-Length names are case insensitive. Allow surrounding spaces/tabs on decimal values. Identical numeric repeats are OK; missing, conflicting or invalid lengths return -1. Ignore unrelated headers. Sizes fit safe integers.",
		name: "bodySize",
		source: `function bodySize(headers) { return Number(headers.match(/^Content-Length: (\\d+)/m)?.[1] ?? -1); }`,
		example: text(9, "content-length:\t9"),
		goals: [
			text(-1, "Content-Length: 2\r\nCONTENT-length: 3"),
			text(4, "X: y\nCONTENT-LENGTH:04\ncontent-length: 4 "),
			text(-1, "Content-Length: 4kb"),
			text(-1, "Content-Length: 2\ncontent-length:"),
		],
		preserve: [text(0, "Content-Length: 0"), text(-1, "X-Content-Length: 8"), text(123, "Content-Length: 123")],
	},
	{
		id: "unicode-byte-limit",
		prompt:
			"Fix byteLength(value) for UTF-8 message quotas. Input is well-formed Unicode. Count bytes, not code points or UTF-16 units. Use only standard JavaScript, no TextEncoder or Buffer.",
		name: "byteLength",
		source: `function byteLength(value) { return value.length; }`,
		example: text(2, "é"),
		goals: [text(8, "A界𐐀"), text(3, "e\u0301"), text(6, "\u007f\u07ff\u0800")],
		preserve: [text(0, ""), text(4, "a\n\0z")],
	},
	{
		id: "query-page",
		prompt:
			"Fix page(query) for a raw query string without '?'. Split on '&' then the first '='; percent-decode names and values. Last valid 'page' wins. Valid values are ASCII decimal digits in 1..999. Ignore invalid values and decoding errors. Default to 1. No URL APIs.",
		name: "page",
		source: `function page(query) { return Number(query.match(/(?:^|&)page=(\\d+)/)?.[1] ?? 1); }`,
		example: text(4, "page=2&page=4"),
		goals: [
			text(9, "%70age=%39&page=%ZZ"),
			text(1, "page=1000&page=0"),
			text(3, "page=3&page=7x&page=5=6"),
			text(999, "%xx=1&page=0999"),
		],
		preserve: [text(1, "otherpage=2"), text(6, "x=z&page=6&debug")],
	},
	{
		id: "config-precedence",
		prompt:
			"Fix workers(config) using the active config specification. Ignore malformed lines and unsupported sections.",
		notes: {
			"config.txt":
				"LF-separated lines. Trim lines. Start in [server]. A [name] header switches section. In [server], last valid workers=N wins, allowing spaces around '=' and trailing # comments. N is one digit from 1 to 8. Default 2.",
		},
		name: "workers",
		source: `function workers(config) { return Number(config.match(/^workers=(\\d+)/m)?.[1] ?? 2); }`,
		example: text(5, "workers=3\nworkers = 5"),
		goals: [
			text(6, "[db]\nworkers=1\n[server]\n workers = 6 # max\nworkers=9"),
			text(2, "workers=0\nworkers=30\n# workers=3"),
			text(4, "workers=4\n[other]\nworkers=8"),
		],
		preserve: [text(2, ""), text(7, "[server]\nworkers=7")],
	},
	{
		id: "calendar-validation",
		prompt:
			"Fix validDate(value) to return 1 only for real Gregorian dates in strict YYYY-MM-DD form, years 0001 through 9999. Return 0 otherwise. Avoid timezone-dependent results.",
		name: "validDate",
		source: `function validDate(value) { return Number(/^\\d{4}-\\d{2}-\\d{2}$/.test(value)); }`,
		example: text(0, "2023-02-29"),
		goals: [
			text(0, "1900-02-29"),
			text(0, "2024-04-31"),
			text(0, "0000-01-01"),
			text(0, "2020-00-12"),
			text(0, "2000-03-00"),
			text(0, "2024-13-01"),
		],
		preserve: [text(1, "2000-02-29"), text(1, "2024-02-29"), text(1, "0001-12-31"), text(0, "2020-1-1")],
	},
	{
		id: "path-normalization",
		prompt:
			"Fix depth(path) for a virtual archive. Return the remaining segment count after ignoring empty and '.' segments and resolving '..'. Return -1 immediately if a '..' would escape the root. Only '/' separates segments; leading slash is allowed.",
		name: "depth",
		source: `function depth(path) { return path.split('/').filter(Boolean).length; }`,
		example: text(1, "a/b/.."),
		goals: [text(-1, "a/../../b"), text(0, "/./a//../"), text(2, ".../.env/./"), text(-1, "../x/y")],
		preserve: [text(0, "/"), text(3, "a//b/c/")],
	},
];

const events: Scenario[] = [
	{
		id: "ledger-idempotency",
		prompt:
			"Fix balance(entries) for webhook redelivery. Rows are [account, eventId, signedCents]. Apply only the first event per account and eventId. Return the combined balance, initially zero.",
		name: "balance",
		source: `function balance(entries) { return entries.reduce((sum, row) => sum + row[2], 0); }`,
		example: rows(6, [1, 2, 6], [1, 2, 6]),
		goals: [rows(2, [1, 23, 5], [12, 3, -3], [1, 23, 8]), rows(3, [0, 0, 0], [1, 0, 4], [0, 0, 6], [1, 1, -1])],
		preserve: [rows(0), rows(-3, [1, 0, 1], [1, 2, -4])],
	},
	{
		id: "rate-sliding-window",
		prompt:
			"Implement accepted(requests) for chronological [second, client] requests. Accept at most two per client in (now-10, now], processing ties in input order. Rejections consume no capacity. Return total accepted.",
		name: "accepted",
		source: `function accepted(requests) { return requests.length; }`,
		example: rows(2, [1, 1], [2, 1], [3, 1]),
		goals: [rows(4, [0, 1], [0, 1], [1, 1], [10, 1], [10, 1]), rows(3, [5, 1], [8, 1], [10, 1], [11, 2], [14, 1])],
		preserve: [rows(0), rows(3, [1, 0], [2, 0], [11, 0])],
	},
	{
		id: "cache-lru",
		prompt:
			"Implement misses(accesses) for an initially empty capacity-two LRU cache. Each [key] is a read. Hits refresh recency, misses insert and evict the least recently used key when full. Count misses.",
		name: "misses",
		source: `function misses(accesses) { return new Set(accesses.map(([key]) => key)).size; }`,
		example: rows(4, [1], [2], [3], [1]),
		goals: [
			rows(4, [0], [1], [0], [2], [0], [1]),
			rows(6, [3], [2], [1], [3], [2], [1]),
			rows(3, [1], [2], [1], [3], [1]),
		],
		preserve: [rows(0), rows(2, [0], [0], [2], [0])],
	},
	{
		id: "queue-cancellation",
		prompt:
			"Repair nextJob(events). [1,id,priority] queues or replaces a job, moving it to the back of its priority. [0,id] cancels if present. Return the highest numeric priority live job id, FIFO on ties; -1 if empty.",
		name: "nextJob",
		source: `function nextJob(events) { return events.find(([op]) => op === 1)?.[1] ?? -1; }`,
		example: rows(2, [1, 1, 1], [1, 2, 5]),
		goals: [
			rows(3, [1, 0, 9], [1, 3, -2], [0, 0]),
			rows(2, [1, 1, 3], [1, 2, 3], [1, 1, 3]),
			rows(-1, [0, 8], [1, 2, 1], [0, 2]),
		],
		preserve: [rows(-1), rows(0, [1, 0, 4], [1, 1, 4])],
	},
	{
		id: "transaction-savepoints",
		prompt:
			"Extend committed(log) with nested savepoints. [0,delta] changes a counter starting at zero. [1] opens a savepoint, [2] commits the latest into its parent, [3] rolls it back. Commands are well nested. Roll back any still open at EOF. Return final counter.",
		name: "committed",
		source: `function committed(log) { return log.reduce((sum, [, delta = 0]) => sum + delta, 0); }`,
		example: rows(1, [0, 1], [1], [0, 7], [3]),
		goals: [rows(0, [1], [0, 4], [1], [0, 2], [2], [3]), rows(5, [1], [0, 5], [1], [0, 1], [3], [2], [1], [0, -8])],
		preserve: [rows(0), rows(-2, [0, 1], [1], [0, -3], [2])],
	},
	{
		id: "incident-sessions",
		prompt:
			"Fix online(events) to sum completed connection durations. Chronological [second, user, connected] uses 1 for open and 0 for close. Ignore duplicate opens, unmatched closes, and sessions still open at EOF. Users overlap independently.",
		name: "online",
		source: `function online(events) { return events.reduce((n, [t,, open]) => n + (open ? -t : t), 0); }`,
		example: rows(4, [1, 2, 1], [3, 2, 1], [5, 2, 0]),
		goals: [
			rows(3, [0, 2, 1], [1, 1, 0], [2, 1, 1], [3, 2, 0], [4, 2, 0]),
			rows(5, [1, 1, 1], [2, 1, 0], [2, 1, 1], [3, 1, 1], [6, 1, 0]),
		],
		preserve: [rows(0), rows(6, [0, 1, 1], [1, 2, 1], [2, 1, 0], [5, 2, 0])],
	},
	{
		id: "replication-tombstones",
		prompt:
			"Fix liveCount(updates) for out-of-order [id, revision, present] snapshots. Highest revision wins per id, ties favor deletion (present=0). Newer live records (present=1) can resurrect. Count live ids.",
		name: "liveCount",
		source: `function liveCount(updates) { return updates.filter(row => row[2]).length; }`,
		example: rows(0, [2, 2, 0], [2, 1, 1]),
		goals: [
			rows(0, [1, 2, 0], [1, 2, 1], [0, 0, 1], [0, 0, 0]),
			rows(2, [1, 1, 1], [2, 2, 1], [1, 2, 0], [1, 3, 1], [2, 1, 0]),
		],
		preserve: [rows(0), rows(1, [2, 1, 0], [2, 2, 1])],
	},
	{
		id: "circuit-breaker",
		prompt:
			"Implement attempts(requests) for a single endpoint per call. Chronological [second, success] uses 1 for success. After two consecutive failures, skip requests for 5 seconds starting immediately. At or after expiry reset failures and resume. Success resets failures. Count executed requests.",
		name: "attempts",
		source: `function attempts(requests) { return requests.length; }`,
		example: rows(2, [1, 0], [2, 0], [3, 1]),
		goals: [
			rows(5, [0, 0], [0, 0], [0, 1], [4, 0], [5, 0], [6, 0], [7, 1], [11, 1]),
			rows(4, [1, 0], [2, 1], [3, 0], [3, 0], [4, 1]),
		],
		preserve: [rows(0), rows(3, [1, 0], [2, 0], [7, 1])],
	},
	{
		id: "undo-redo",
		prompt:
			"Extend counter(commands) with undo and redo. Start at zero. [1,n] adds n and clears redo, [2] undoes the last active addition, [3] reapplies the last undone addition. Ignore unavailable operations. Return final value.",
		name: "counter",
		source: `function counter(commands) { return commands.reduce((n, [, d = 0]) => n + d, 0); }`,
		example: rows(0, [1, 3], [2]),
		goals: [
			rows(3, [1, 3], [1, -2], [2], [2], [3]),
			rows(4, [1, 7], [2], [1, 4], [3]),
			rows(0, [2], [1, 8], [2], [3], [2], [2]),
		],
		preserve: [rows(0), rows(2, [1, -1], [1, 3], [2], [3])],
	},
	{
		id: "inventory-allocation",
		prompt:
			"Fix fulfilled(events) per warehouse policy. Process events in arrival order, returning the number of orders fully served.",
		notes: {
			"warehouse.txt":
				"No initial stock. [0,sku,units] restocks. [1,sku,units,...] is one order with one or more pairs. Units are positive. Aggregate duplicate SKUs. Reject an entire order without changing stock if any item is short; otherwise deduct all items.",
		},
		name: "fulfilled",
		source: `function fulfilled(events) { return events.filter(([op]) => op === 1).length; }`,
		example: rows(0, [1, 2, 1]),
		goals: [
			rows(1, [0, 1, 2], [1, 1, 1, 2, 1], [1, 1, 2]),
			rows(1, [0, 0, 4], [1, 0, 3, 0, 2], [1, 0, 3], [1, 0, 2]),
			rows(1, [0, 2, 1], [0, 3, 1], [1, 2, 1, 3, 1], [1, 3, 1]),
		],
		preserve: [rows(0), rows(2, [0, 1, 3], [1, 1, 1], [1, 1, 2])],
	},
];

const systems: Scenario[] = [
	{
		id: "build-critical-path",
		prompt:
			"Fix buildTime(jobs) for unlimited parallel workers. Row index is job id, row is [duration, ...prerequisiteIds]. All ids exist, forward references allowed. Each job starts when all prerequisites finish. Return total makespan, or -1 if any dependency cycle exists.",
		name: "buildTime",
		source: `function buildTime(jobs) { return jobs.reduce((sum, [duration]) => sum + duration, 0); }`,
		example: rows(5, [5], [3]),
		goals: [
			rows(10, [2, 1, 2], [3, 3], [5, 3], [3]),
			rows(-1, [2, 1], [3, 0], [4]),
			rows(-1, [1, 0]),
			rows(9, [9], [1], [2, 1]),
		],
		preserve: [rows(0), rows(6, [1], [2, 0], [3, 1])],
	},
	{
		id: "routing-longest-prefix",
		prompt:
			"Fix destination(table). Row zero is [key] (0..255). Other rows are [prefixByte, prefixLength, destinationId] in arbitrary order. Match the most significant prefixLength bits (0..8), ignoring low bits. Return the longest match, first on ties, -1 for no match.",
		name: "destination",
		source: `function destination(table) { return table.slice(1).find(([p]) => p === table[0][0])?.[2] ?? -1; }`,
		example: rows(2, [135], [128, 4, 2]),
		goals: [
			rows(7, [173], [0, 0, 1], [175, 6, 7], [172, 6, 9], [128, 1, 2]),
			rows(0, [255], [0, 0, 0]),
			rows(4, [1], [1, 0, 3], [1, 8, 4]),
		],
		preserve: [rows(-1, [0], [128, 1, 2]), rows(3, [255], [255, 8, 3])],
	},
	{
		id: "pagination-cursor",
		prompt:
			"Fix nextId(rows) for descending keyset pagination. First row is [cursorTimestamp,cursorId]. Remaining unsorted records are [timestamp,id]. Return the id immediately AFTER that cursor in descending timestamp then descending id order. Cursor need not exist. Return -1 if exhausted.",
		name: "nextId",
		source: `function nextId(rows) { return rows.slice(1).find(([t]) => t < rows[0][0])?.[1] ?? -1; }`,
		example: rows(2, [5, 3], [5, 2]),
		goals: [
			rows(8, [5, 10], [4, 11], [5, 12], [5, 2], [5, 8], [5, 10]),
			rows(12, [10, 1], [1, 9], [8, 4], [8, 12], [11, 0]),
		],
		preserve: [rows(-1, [5, 1], [5, 1], [7, 2]), rows(0, [5, 1], [4, 0])],
	},
	{
		id: "monitor-weighted-percentile",
		prompt:
			"Fix p95(buckets) to return the nearest-rank 95th percentile of latency from unsorted [milliseconds,count] buckets. Rank is ceil(0.95 * total count), one-based. Return -1 when empty. Nonnegative counts can reach one billion; do not expand buckets.",
		name: "p95",
		source: `function p95(buckets) { return Math.max(-1, ...buckets.map(([ms]) => ms)); }`,
		example: rows(4, [4, 19], [9, 1]),
		goals: [
			rows(10, [50, 2], [1, 18], [10, 20]),
			rows(-1, [10, 0]),
			rows(3, [3, 1000000000], [9, 17], [1, 10]),
			rows(8, [8, 1], [7, 18], [9, 0]),
		],
		preserve: [rows(-1), rows(5, [5, 1], [2, 1])],
	},
	{
		id: "stream-framing",
		prompt:
			"Fix frames(chunks) for a length-prefixed byte stream split into arbitrary chunks. Each frame begins with a one-byte payload length, followed by exactly that many bytes. Count complete frames, including zero-length frames. Ignore an incomplete tail.",
		name: "frames",
		source: `function frames(chunks) { return chunks.length; }`,
		example: rows(2, [1, 8, 0]),
		goals: [rows(1, [3], [], [0, 1], [2, 3, 0]), rows(0, [], [255, 2]), rows(4, [0, 0, 2], [1, 0, 0])],
		preserve: [rows(0), rows(2, [1, 3], [2, 4, 5])],
	},
	{
		id: "release-selection",
		prompt:
			"Fix pick(rows) for dependency upgrades. First row is [major,minor,patch] currently deployed. Remaining rows are [major,minor,patch,stable] candidates. Return the original row index of the highest strictly newer stable (1) version of the SAME major, earliest tie, or -1. Compare components numerically.",
		name: "pick",
		source: `function pick(rows) { return rows.findIndex(row => row[3] === 1); }`,
		example: rows(-1, [1, 0, 0], [2, 0, 0, 1]),
		goals: [
			rows(2, [1, 2, 9], [1, 2, 12, 1], [1, 10, 0, 1], [1, 10, 0, 1], [1, 11, 0, 0]),
			rows(-1, [0, 2, 1], [0, 2, 1, 1], [0, 1, 17, 1]),
			rows(3, [2, 1, 1], [2, 1, 2, 1], [2, 1, 9, 1], [2, 1, 11, 1]),
		],
		preserve: [rows(-1, [1, 0, 0]), rows(1, [1, 0, 0], [1, 0, 4, 1])],
	},
	{
		id: "retry-backoff",
		prompt:
			"Fix delay(responses) per retry policy. Sum waits before reaching a terminal response or running out of recorded attempts. Never wait after the last row.",
		notes: {
			"retry.txt":
				"[status,retryAfterSeconds]. Only 429 and 500..599 retry. Wait 1, 2, 4, 8, 8, ... seconds between attempts, increased to retryAfterSeconds when larger. A server override does not alter the sequence.",
		},
		name: "delay",
		source: `function delay(responses) { return Math.max(0, responses.length - 1); }`,
		example: rows(3, [500, 0], [503, 0], [200, 0]),
		goals: [
			rows(12, [429, 10], [599, 0], [400, 1], [500, 0]),
			rows(23, [500, 0], [500, 0], [500, 0], [500, 0], [500, 0], [500, 20]),
			rows(0, [404, 1], [200, 0]),
		],
		preserve: [rows(0), rows(1, [500, 0], [200, 0])],
	},
	{
		id: "storage-alignment",
		prompt:
			"Fix layout(fields) for binary records. Each [size,alignment] field must start at the smallest offset >= previous end divisible by its positive alignment. Start at zero. Round total size up to the largest alignment, returning 0 for no fields.",
		name: "layout",
		source: `function layout(fields) { return fields.reduce((n, [size]) => n + size, 0); }`,
		example: rows(8, [1, 1], [4, 4]),
		goals: [rows(16, [1, 1], [4, 4], [1, 1], [4, 4]), rows(8, [4, 4], [2, 2]), rows(12, [2, 3], [3, 3], [2, 4])],
		preserve: [rows(0), rows(8, [4, 4], [2, 2], [2, 2])],
	},
	{
		id: "scheduler-workers",
		prompt:
			"Implement completion(jobs) for two identical workers available at time zero. Jobs are [arrival,duration] in queue order with nondecreasing arrivals. Assign each to the earliest free worker, starting no earlier than arrival. Return the last finish time, or zero if empty.",
		name: "completion",
		source: `function completion(jobs) { return jobs.reduce((t, [a, d]) => Math.max(t, a) + d, 0); }`,
		example: rows(5, [0, 5], [0, 2]),
		goals: [
			rows(10, [1, 5], [1, 2], [2, 7], [4, 1]),
			rows(25, [0, 9], [3, 1], [20, 2], [20, 5], [20, 1]),
			rows(8, [0, 8], [0, 1], [1, 1], [2, 1]),
		],
		preserve: [rows(0), rows(8, [1, 2], [5, 3])],
	},
	{
		id: "network-islands",
		prompt:
			"Fix networks(rows). First row [n] declares nodes 0..n-1. Remaining rows are undirected links [a,b], possibly redundant or self links. Return the number of connected components, including isolated nodes.",
		name: "networks",
		source: `function networks(rows) { return rows[0][0] - (rows.length - 1); }`,
		example: rows(1, [3], [0, 1], [1, 2], [2, 0]),
		goals: [rows(3, [5], [1, 1], [1, 2], [2, 1], [3, 4]), rows(2, [6], [0, 3], [2, 4], [3, 4], [1, 2], [1, 0])],
		preserve: [rows(0, [0]), rows(3, [4], [1, 2])],
	},
];

const integrations: Scenario[] = [
	{
		id: "refactor-dispatch",
		prompt:
			"Simplify dispatch(rows) to at most two levels of brace nesting including the function. Preserve the first eligible destination (including zero) for [id,enabled,load,capacity] rows and the -1 fallback. enabled is 0 or 1.",
		name: "dispatch",
		source: `function dispatch(rows) {
  for (const [id, enabled, load, capacity] of rows) {
    if (enabled) {
      if (load < capacity) { return id; }
    }
  }
  return -1;
}`,
		maxDepth: 2,
		example: rows(2, [1, 0, 0, 1], [2, 1, 4, 5]),
		goals: [rows(0, [4, 1, 5, 5], [0, 1, 0, 1], [5, 1, 0, 2]), rows(-1, [4, 0, 0, 4], [5, 1, 8, 7])],
		preserve: [rows(-1), rows(7, [7, 1, 1, 2], [2, 1, 0, 1])],
	},
	{
		id: "refactor-audit",
		prompt:
			"Flatten alerts(events) to at most two levels of brace nesting including the function. Preserve the existing severity, suppression and escalation rules for [severity,suppressed,escalated] with numeric severity and 0/1 flags.",
		name: "alerts",
		source: `function alerts(events) {
  let total = 0;
  for (const [severity, suppressed, escalated] of events) {
    if (!suppressed) {
      if (severity >= 3) { total += escalated ? 2 : 1; }
      else if (escalated) { total++; }
    }
  }
  return total;
}`,
		maxDepth: 2,
		example: rows(2, [3, 0, 1]),
		goals: [rows(2, [2, 0, 1], [3, 0, 0], [5, 1, 1]), rows(3, [6, 0, 1], [1, 0, 1], [1, 0, 0])],
		preserve: [rows(0), rows(1, [4, 0, 0], [2, 1, 1], [2, 0, 0])],
	},
	{
		id: "architecture-clock",
		prompt:
			"Allow an optional clock function in expired(deadlines, clock), defaulting to localNow. Take exactly one snapshot even for empty input. Count deadlines <= that time. Test rows are [injectedTime,...deadlines]; -1 selects the default clock.",
		name: "expired",
		source: `function localNow() { return 100; }
function expired(deadlines) { return deadlines.filter(t => t <= localNow()).length; }`,
		call: `(() => {
  const [time, ...values] = rows[0];
  const deadlines = Object.freeze(values);
  if (time === -1) return candidate(deadlines);
  let calls = 0;
  const count = candidate(deadlines, () => time + calls++);
  return calls === 1 ? count : null;
})()`,
		example: rows(1, [2, 2, 3]),
		goals: [rows(2, [0, 0, 1, 0]), rows(0, [5]), rows(3, [500, 499, 500, 0, 501])],
		preserve: [rows(2, [-1, 100, 101, 1]), rows(0, [-1])],
	},
	{
		id: "architecture-observer",
		prompt:
			"Extend apply(deltas, notify) with an optional observer. Start at zero, return final balance, and call notify(newBalance) in order after every nonzero delta only. Test row [1,...deltas] supplies the observer; [0,...deltas] omits it.",
		name: "apply",
		source: `function apply(deltas) { return deltas.reduce((n, d) => n + d, 0); }`,
		call: `(() => {
  const [observe, ...values] = rows[0];
  const deltas = Object.freeze(values);
  if (!observe) return candidate(deltas);
  const seen = [];
  const result = candidate(deltas, value => { seen.push(value); });
  let i = 0, sum = 0;
  for (const delta of deltas) if (delta && seen[i++] !== (sum += delta)) return null;
  return i === seen.length ? result : null;
})()`,
		example: rows(3, [1, 1, 2]),
		goals: [rows(0, [1, 3, 0, -3]), rows(-4, [1, 0, -5, 1, 0]), rows(0, [1, 0])],
		preserve: [rows(0, [0]), rows(2, [0, -1, 3])],
	},
	{
		id: "recovery-reader",
		prompt:
			"Make first(keys, read) tolerate missing records: call read(key) in order, skip exceptions and nulls, stop at the first number (including zero), or return -1 if none. Test rows [key,status,value] use distinct keys: 0=null, 1=number, 2=throws.",
		name: "first",
		source: `function first(keys, read) { return keys.length ? read(keys[0]) : -1; }`,
		call: `(() => {
  const keys = Object.freeze(rows.map(row => row[0]));
  let i = 0, valid = true;
  const value = candidate(keys, key => {
    const row = rows[i++];
    if (!row || row[0] !== key) { valid = false; return null; }
    if (row[1] === 2) throw new Error('offline');
    return row[1] === 1 ? row[2] : null;
  });
  const found = rows.findIndex(row => row[1] === 1);
  return valid && i === (found === -1 ? rows.length : found + 1) ? value : null;
})()`,
		example: rows(7, [4, 2, 0], [6, 1, 7]),
		goals: [rows(0, [7, 0, 4], [1, 2, 4], [4, 1, 0], [2, 1, 9]), rows(-1, [0, 2, 4], [9, 0, 1])],
		preserve: [rows(-1), rows(-3, [4, 1, -3], [1, 1, 3])],
	},
	{
		id: "context-retention",
		prompt:
			"Fix purgeable(records) after rollout. Follow the active policy named in release.txt and return the number eligible for removal.",
		notes: {
			"release.txt":
				"Policy B is active for all records. Rows: [ageDays,tier,legalHold]. Hold (1) always prevents removal.",
			"A.txt": "Old policy: remove records after 30 days regardless of tier.",
			"B.txt": "Remove at age >= 7 days for tier 0, >= 90 for tier 1. Retain unknown tiers indefinitely.",
		},
		name: "purgeable",
		source: `function purgeable(records) { return records.filter(([days]) => days > 30).length; }`,
		example: rows(1, [7, 0, 0]),
		goals: [rows(0, [89, 1, 0], [999, 8, 0], [900, 0, 1]), rows(2, [90, 1, 0], [6, 0, 0], [100, 1, 1], [8, 0, 0])],
		preserve: [rows(0), rows(1, [100, 1, 0], [4, 0, 0])],
	},
	{
		id: "context-billing",
		prompt: "Migrate invoice(items) to the contract in plan.txt. Preserve old plans. Return total cents.",
		notes: {
			"plan.txt":
				"Each [plan,units] is a separate nonnegative integer usage line. Plan 1: 4 cents per unit. Plan 2: first 5 free, next 10 at 3 cents each, remainder at 1 cent. Apply the line minimum in fees.txt.",
			"fees.txt": "Plan 2 only: minimum 8 cents for each line with nonzero usage.",
		},
		name: "invoice",
		source: `function invoice(items) { return items.reduce((n, [, units]) => n + units * 4, 0); }`,
		example: rows(8, [2, 1]),
		goals: [rows(45, [1, 1], [2, 18], [2, 5]), rows(47, [2, 15], [2, 8], [2, 7], [2, 0])],
		preserve: [rows(0), rows(48, [1, 0], [1, 12])],
	},
];

const adapters: Fixture[] = [
	{
		kind: "scripts",
		id: "multi-file-zigzag",
		prompt:
			"Implement signed integer transport in both standalone functions pack(n) and unpack(code). Nonnegative n maps to 2*n, negative n to -2*n-1. Decode the exact inverse. Values and codes are safe integers, possibly beyond 32 bits. Test input is [[argument]].",
		files: {
			"pack.js": "function pack(n) { return 2*n; }",
			"unpack.js": "function unpack(code) { return code / 2; }",
		},
		scripts: [
			{
				path: "pack.js",
				name: "pack",
				call: "candidate(rows[0][0])",
				example: rows(1, [-1]),
				goals: [rows(13, [-7]), rows(5999999999, [-3000000000])],
				preserve: [rows(0, [0]), rows(14, [7])],
			},
			{
				path: "unpack.js",
				name: "unpack",
				call: "candidate(rows[0][0])",
				example: rows(-1, [1]),
				goals: [rows(-9, [17]), rows(-3000000000, [5999999999])],
				preserve: [rows(0, [0]), rows(6, [12])],
			},
		],
	},
	{
		kind: "scripts",
		id: "multi-file-permissions",
		prompt:
			"Fix standalone add(mask,flag) and remove(mask,flag) for idempotent permission updates. Set or clear ALL bits of flag without changing other bits. Both inputs are unsigned 16-bit masks. Test input is [[mask,flag]].",
		files: {
			"grant.js": "function add(mask, flag) { return mask + flag; }",
			"revoke.js": "function remove(mask, flag) { return mask - flag; }",
		},
		scripts: [
			{
				path: "grant.js",
				name: "add",
				call: "candidate(...rows[0])",
				example: rows(1, [1, 1]),
				goals: [rows(7, [3, 5]), rows(65535, [65535, 128])],
				preserve: [rows(5, [1, 4]), rows(0, [0, 0])],
			},
			{
				path: "revoke.js",
				name: "remove",
				call: "candidate(...rows[0])",
				example: rows(2, [2, 1]),
				goals: [rows(2, [3, 5]), rows(0, [0, 65535])],
				preserve: [rows(4, [5, 1]), rows(0, [0, 0])],
			},
		],
	},
	{
		kind: "scripts",
		id: "multi-file-pagination",
		prompt:
			"Fix both standalone pager helpers for incomplete final pages. pages(count,size) returns total pages (0 for empty). start(count,size,page) returns a zero-based item offset for a one-based page, or -1 for nonexistent pages. All integers, count >= 0 and size > 0. Test input is one row of arguments.",
		files: {
			"pages.js": "function pages(count, size) { return Math.floor(count / size); }",
			"start.js": "function start(count, size, page) { return (page - 1) * size; }",
		},
		scripts: [
			{
				path: "pages.js",
				name: "pages",
				call: "candidate(...rows[0])",
				example: rows(2, [6, 5]),
				goals: [rows(1, [1, 20]), rows(4, [23, 6])],
				preserve: [rows(0, [0, 1]), rows(2, [8, 4])],
			},
			{
				path: "start.js",
				name: "start",
				call: "candidate(...rows[0])",
				example: rows(-1, [6, 5, 3]),
				goals: [rows(-1, [0, 5, 1]), rows(-1, [8, 4, 0]), rows(-1, [8, 4, 3])],
				preserve: [rows(0, [4, 5, 1]), rows(10, [11, 5, 3])],
			},
		],
	},
];

export const scenarios: Fixture[] = [
	...parsing.map((scenario) => fixture({ ...scenario, call: "candidate(String.fromCharCode(...rows[0]))" })),
	...events.map(fixture),
	...systems.map(fixture),
	...integrations.map(fixture),
	...adapters,
];
