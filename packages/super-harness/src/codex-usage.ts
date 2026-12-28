// On-demand Codex quota lookup. Only locally formatted values reach the account display.
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

const responseSchema = Type.Object({
	rate_limit: Type.Object({
		primary_window: Type.Optional(Type.Unknown()),
		secondary_window: Type.Optional(Type.Unknown()),
	}),
});
const windowSchema = Type.Object({
	limit_window_seconds: Type.Optional(Type.Unknown()),
	used_percent: Type.Optional(Type.Unknown()),
	reset_at: Type.Optional(Type.Unknown()),
	reset_after_seconds: Type.Optional(Type.Unknown()),
});

export async function codexUsage(access: string, accountId: string): Promise<string> {
	const signal = AbortSignal.timeout(10000);
	try {
		const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
			method: "GET",
			redirect: "error",
			headers: { Authorization: `Bearer ${access}`, "ChatGPT-Account-Id": accountId },
			signal,
		});
		if (!response.ok) {
			await response.body?.cancel();
			return `unavailable (HTTP ${response.status})`;
		}
		const body: unknown = await response.json();
		if (!Check(responseSchema, body)) return "unavailable";
		const { primary_window, secondary_window } = body.rate_limit;
		const now = Date.now();
		let short = "unavailable";
		let weekly = "unavailable";
		// A weekly-only plan can report its week in the primary slot.
		for (const [index, window] of [primary_window, secondary_window].entries()) {
			if (!Check(windowSchema, window)) continue;
			const duration = window.limit_window_seconds;
			if (duration === 18000 || (duration === undefined && index === 0)) short = formatWindow(window, now);
			if (duration === 604800 || (duration === undefined && index === 1)) weekly = formatWindow(window, now);
		}
		return `5h      ${short}\n  Weekly  ${weekly}`;
	} catch {
		return signal.aborted ? "unavailable (timed out)" : "unavailable";
	}
}

const timeZone = "Asia/Phnom_Penh";
const resetDate = new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" });
const resetTime = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hour12: true });

function phnomPenhDay(timestamp: number): number {
	// Phnom Penh observes UTC+7 year-round, so local midnight is 17:00 UTC.
	return Math.floor((timestamp + 7 * 3600000) / 86400000);
}

export function formatWindow(
	{ used_percent, reset_at, reset_after_seconds }: Static<typeof windowSchema>,
	now: number,
): string {
	let remaining = "unavailable";
	if (typeof used_percent === "number" && used_percent >= 0 && used_percent <= 100) {
		const percent = 100 - used_percent;
		const filled = Math.round(percent / 5);
		const bar = "█".repeat(filled) + "░".repeat(20 - filled);
		remaining = `${bar}  ${String(Number(percent.toFixed(2))).padStart(2)}%`;
	}
	let reset = typeof reset_at === "number" ? reset_at * 1000 : 0;
	if (!(reset > 0 && reset <= 8.64e15) && typeof reset_after_seconds === "number" && reset_after_seconds >= 0)
		reset = now + reset_after_seconds * 1000;
	if (!(reset > 0 && reset <= 8.64e15)) return `${remaining}  unknown`;
	const days = phnomPenhDay(reset) - phnomPenhDay(now);
	const date = days === 0 ? "Today" : days === 1 ? "Tomorrow" : resetDate.format(reset);
	return `${remaining}  ${date}, ${resetTime.format(reset)}`;
}
