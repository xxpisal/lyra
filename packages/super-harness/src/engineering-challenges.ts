import { arr, compile, int, obj, oneOf, type Static, tuple } from "@earendil-works/pi-schema";

const modules = ["checkout", "port", "adapter", "sdk", "root", "helper"] as const;
const moduleName = oneOf(modules);
type Module = (typeof modules)[number];
const imports = compile(arr(tuple([moduleName, moduleName]), { minItems: 1, maxItems: 20, uniqueItems: true }));

const architectureChecks = [
	{ id: "architecture.port", fix: "Import port directly from both checkout and adapter." },
	{ id: "architecture.direction", fix: "Remove all paths from checkout or port to adapter, sdk or root." },
	{ id: "architecture.infrastructure", fix: "Connect adapter to sdk without reaching checkout; keep sdk a leaf." },
	{ id: "architecture.wiring", fix: "Have root import checkout and adapter directly; never import root." },
	{ id: "architecture.cycles", fix: "Break all import cycles, including self-imports." },
] as const;

export const architecture = {
	key: "architecture",
	label: "Checkout dependency inversion",
	prompt: `"architecture": [["checkout","port"],...] (1-20 unique [importer,dependency] pairs). Decouple checkout from its payment sdk. Use only checkout, port, adapter, sdk, root and optional helper. Both checkout and adapter must directly import port. Neither core module (checkout, port) may reach adapter, sdk or root even indirectly. Adapter must reach sdk but not checkout; sdk imports nothing. Composition root must directly import checkout and adapter; nothing imports root. No cycles.`,
	checks: architectureChecks,
	grade(value: unknown): string[] {
		if (!imports.check(value)) return architectureChecks.map(({ id }) => id);
		const direct = (from: Module, to: Module) => value.some(([a, b]) => a === from && b === to);
		const reachable = new Map<Module, Set<Module>>();
		for (const source of modules) {
			// Start with one-hop imports so reaching the source itself means a cycle.
			const seen = new Set(modules.filter((target) => direct(source, target)));
			for (const next of seen) {
				for (const [from, to] of value) if (from === next) seen.add(to);
			}
			reachable.set(source, seen);
		}
		const reaches = (from: Module, to: Module) => reachable.get(from)?.has(to);
		const [port, direction, infrastructure, wiring, cycles] = architectureChecks;
		const failed: string[] = [];
		if (!direct("checkout", "port") || !direct("adapter", "port")) failed.push(port.id);
		for (const core of ["checkout", "port"] as const) {
			if (reaches(core, "adapter") || reaches(core, "sdk") || reaches(core, "root")) {
				failed.push(direction.id);
				break;
			}
		}
		if (!reaches("adapter", "sdk") || reaches("adapter", "checkout") || value.some(([from]) => from === "sdk")) {
			failed.push(infrastructure.id);
		}
		if (!direct("root", "checkout") || !direct("root", "adapter") || value.some(([, to]) => to === "root")) {
			failed.push(wiring.id);
		}
		if (modules.some((name) => reaches(name, name))) failed.push(cycles.id);
		return failed;
	},
} as const;

const ticks = int({ minimum: 0, maximum: 100 });
const vector = obj({ ttl1: ticks, gap: ticks, ttl2: ticks, delay: ticks, expected: oneOf([0, 1, 2]) });
const vectors = compile(arr(vector, { minItems: 1, maxItems: 8 }));

const accuracy = { id: "testing.accuracy", fix: "Expect 2 only before the second expiry, otherwise 0." };
const controls = {
	id: "testing.controls",
	fix: "Expect 2 on a read before ttl2 expires and 0 on another read exactly at delay = ttl2 > 0.",
};
const mutants = [
	{
		id: "testing.inclusive",
		fix: "Read exactly at expiry to catch an inclusive deadline.",
		read: ({ delay, ttl2 }) => (delay <= ttl2 ? 2 : 0),
	},
	{
		id: "testing.zero",
		fix: "Check that a zero TTL does not keep the new value forever.",
		read: ({ delay, ttl2 }) => (ttl2 === 0 || delay < ttl2 ? 2 : 0),
	},
	{
		id: "testing.overwrite",
		fix: "Replace a live entry and read before its original deadline to catch an ignored write.",
		read: ({ ttl1, gap, ttl2, delay }) => {
			if (gap < ttl1) return gap + delay < ttl1 ? 1 : 0;
			return delay < ttl2 ? 2 : 0;
		},
	},
	{
		id: "testing.deadline",
		fix: "Overwrite a live entry and read between deadlines to catch reuse of the original expiry.",
		read: ({ ttl1, gap, ttl2, delay }) => (gap + delay < (gap < ttl1 ? ttl1 : gap + ttl2) ? 2 : 0),
	},
] satisfies { id: string; fix: string; read: (test: Static<typeof vector>) => number }[];

const testingChecks = [accuracy, controls, ...mutants.map(({ id, fix }) => ({ id, fix }))];

export const testing = {
	key: "testing",
	label: "TTL cache regression tests",
	prompt: `"testing": [{"ttl1":5,"gap":1,"ttl2":2,"delay":1,"expected":2},...] (1-8 tests, all times integers 0-100). Each starts empty: write value 1 with ttl1, wait gap, overwrite same key with 2 and ttl2, wait delay, read once. Expected is the value or 0 for miss. Each write replaces value and expiry; expired at age >= TTL, including TTL zero. Include both a still-live read (delay < ttl2, expected 2) and a read exactly at a positive expiry (delay = ttl2 > 0, expected 0). Catch four bugs: inclusive expiry, zero TTL never expires, ignoring writes over live entries, and updating a live value but retaining its old deadline.`,
	checks: testingChecks,
	grade(value: unknown): string[] {
		if (!vectors.check(value)) return testingChecks.map(({ id }) => id);
		const correct = value.filter(({ gap, ttl2, delay, expected }) => {
			const expires = gap + ttl2;
			return expected === (gap + delay < expires ? 2 : 0);
		});
		const failed = correct.length === value.length ? [] : [accuracy.id];
		const live = correct.some(({ expected }) => expected === 2);
		const atExpiry = correct.some(({ ttl2, delay }) => ttl2 > 0 && delay === ttl2);
		if (!live || !atExpiry) failed.push(controls.id);
		for (const mutant of mutants) {
			if (!correct.some((test) => mutant.read(test) !== test.expected)) failed.push(mutant.id);
		}
		return failed;
	},
} as const;
