// Compact, redacted, SHA-256-verified cross-device handoff packets for resuming Lyra sessions cleanly.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { redactSecrets } from "./secrets.ts";
import type { Provenance } from "./types.ts";

export const HANDOFF_PACKET_RELATIVE_PATH = join(".pi", "handoff-packet.json");

export interface HandoffPacketPayload {
	version: 1;
	goal: string;
	branch: string;
	head: string;
	changedFiles: string[];
	checksPassed: string[];
	unresolvedRisks: string[];
	nextStep: string;
	provenance: Provenance;
}

export interface SignedHandoffPacket extends HandoffPacketPayload {
	digest: string;
}

function canonicalPayload(payload: HandoffPacketPayload): string {
	return JSON.stringify({
		version: payload.version,
		goal: payload.goal,
		branch: payload.branch,
		head: payload.head,
		changedFiles: payload.changedFiles,
		checksPassed: payload.checksPassed,
		unresolvedRisks: payload.unresolvedRisks,
		nextStep: payload.nextStep,
		provenance: payload.provenance,
	});
}

function computeDigest(payload: HandoffPacketPayload): string {
	return createHash("sha256").update(canonicalPayload(payload)).digest("hex");
}

function cleanText(text: string, maxLen = 400): string {
	return redactSecrets(text).text.trim().slice(0, maxLen);
}

/** Build a redacted, SHA-256-verified handoff packet suitable for resuming across devices or cloud runners. */
export function createHandoffPacket(input: Omit<HandoffPacketPayload, "version">): SignedHandoffPacket {
	const payload: HandoffPacketPayload = {
		version: 1,
		goal: cleanText(input.goal, 400),
		branch: cleanText(input.branch, 120),
		head: cleanText(input.head, 64),
		changedFiles: input.changedFiles.slice(0, 40).map((f) => cleanText(f, 200)),
		checksPassed: input.checksPassed.slice(0, 16).map((c) => cleanText(c, 160)),
		unresolvedRisks: input.unresolvedRisks.slice(0, 16).map((r) => cleanText(r, 240)),
		nextStep: cleanText(input.nextStep, 400),
		provenance: input.provenance,
	};
	return { ...payload, digest: computeDigest(payload) };
}

/** Verify packet schema and SHA-256 integrity digest. Fails closed on tampering. */
export function verifyHandoffPacket(
	value: unknown,
): { ok: true; packet: SignedHandoffPacket } | { ok: false; reason: string } {
	if (!value || typeof value !== "object") return { ok: false, reason: "Invalid handoff packet object." };
	const p = value as Partial<SignedHandoffPacket>;
	if (p.version !== 1 || typeof p.goal !== "string" || typeof p.digest !== "string" || !p.provenance) {
		return { ok: false, reason: "Missing required handoff packet fields." };
	}
	const payload: HandoffPacketPayload = {
		version: 1,
		goal: p.goal,
		branch: p.branch ?? "unknown",
		head: p.head ?? "unknown",
		changedFiles: Array.isArray(p.changedFiles) ? p.changedFiles : [],
		checksPassed: Array.isArray(p.checksPassed) ? p.checksPassed : [],
		unresolvedRisks: Array.isArray(p.unresolvedRisks) ? p.unresolvedRisks : [],
		nextStep: p.nextStep ?? "",
		provenance: p.provenance,
	};
	if (computeDigest(payload) !== p.digest) {
		return { ok: false, reason: "Handoff packet SHA-256 digest mismatch (tampered or corrupted)." };
	}
	return { ok: true, packet: { ...payload, digest: p.digest } };
}

/** Render a handoff packet into a compact readable summary for resuming work. */
export function formatHandoffPacket(packet: SignedHandoffPacket): string {
	return [
		`Handoff Packet (${packet.digest.slice(0, 12)})`,
		`Goal: ${packet.goal}`,
		`Git: ${packet.branch} @ ${packet.head.slice(0, 12)} (${packet.changedFiles.length} changed file(s))`,
		...(packet.changedFiles.length ? [`Files: ${packet.changedFiles.slice(0, 8).join(", ")}`] : []),
		...(packet.checksPassed.length ? [`Checks: ${packet.checksPassed.join("; ")}`] : []),
		...(packet.unresolvedRisks.length ? [`Risks: ${packet.unresolvedRisks.join("; ")}`] : []),
		`Next: ${packet.nextStep || "Review state and continue."}`,
		`Provenance: ${packet.provenance.agent} via ${packet.provenance.activity} at ${packet.provenance.recordedAt}`,
	].join("\n");
}

function readGitSnapshot(cwd: string): { branch: string; head: string; changedFiles: string[] } {
	const runGit = (args: string[]): string => {
		try {
			return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		} catch {
			return "";
		}
	};
	const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"]) || "unknown";
	const head = runGit(["rev-parse", "HEAD"]) || "unknown";
	const status = runGit(["status", "--porcelain"]);
	const changedFiles = status
		? status
				.split("\n")
				.map((line) => line.slice(3).trim())
				.filter(Boolean)
		: [];
	return { branch, head, changedFiles };
}

/** Register `/handoff export <goal> | inspect` for portable verified session handoffs. */
export function registerHandoffPacket(pi: ExtensionAPI): void {
	pi.registerCommand("handoff", {
		description: "Export or inspect a verified cross-device handoff packet (/handoff export <goal> | inspect)",
		async handler(args, ctx) {
			const trimmed = args.trim();
			const [sub = "inspect", ...rest] = trimmed.split(/\s+/);
			const cmd = sub.toLowerCase();
			const target = join(ctx.cwd, HANDOFF_PACKET_RELATIVE_PATH);

			if (cmd === "inspect" || cmd === "status") {
				if (!existsSync(target)) {
					return ctx.ui.notify(
						`No ${HANDOFF_PACKET_RELATIVE_PATH} found. Run /handoff export <goal> to create one.`,
						"info",
					);
				}
				try {
					const verified = verifyHandoffPacket(JSON.parse(readFileSync(target, "utf8")));
					if (!verified.ok) return ctx.ui.notify(`Invalid handoff packet: ${verified.reason}`, "warning");
					return ctx.ui.notify(formatHandoffPacket(verified.packet), "info");
				} catch {
					return ctx.ui.notify(`Could not read ${HANDOFF_PACKET_RELATIVE_PATH}.`, "warning");
				}
			}

			if (cmd === "export") {
				const goal = rest.join(" ").trim();
				if (!goal) return ctx.ui.notify("Usage: /handoff export <goal>", "warning");
				const git = readGitSnapshot(ctx.cwd);
				const packet = createHandoffPacket({
					goal,
					branch: git.branch,
					head: git.head,
					changedFiles: git.changedFiles,
					checksPassed: [],
					unresolvedRisks: [],
					nextStep: "Inspect changed files, run checks, and continue from this handoff.",
					provenance: {
						agent: "user",
						activity: "/handoff export",
						inputs: git.changedFiles.slice(0, 16),
						recordedAt: new Date().toISOString(),
					},
				});
				mkdirSync(dirname(target), { recursive: true });
				const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
				writeFileSync(tmp, `${JSON.stringify(packet, null, 2)}\n`, "utf8");
				renameSync(tmp, target);
				ctx.ui.notify(`Exported ${HANDOFF_PACKET_RELATIVE_PATH}\n${formatHandoffPacket(packet)}`, "info");
				return;
			}

			ctx.ui.notify("Usage: /handoff export <goal> | /handoff inspect", "warning");
		},
	});
}
