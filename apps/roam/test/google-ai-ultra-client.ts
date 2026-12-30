// Compare Roam's Google token exchange with the coding agent's client without printing either client's values.

import assert from "node:assert/strict";
import { PI_GOOGLE_AI_ULTRA_CLIENT as pi } from "../../../packages/coding-agent/src/core/client-identity.ts";

/** Checks both clients against the test configuration so two empty defaults cannot pass for parity. */
export function assertGoogleAiUltraClient(form: URLSearchParams): void {
	assert.ok(pi.clientId === process.env.GOOGLE_AI_ULTRA_CLIENT_ID, "pi uses the test client id");
	assert.ok(pi.clientSecret === process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET, "pi uses the test client secret");
	assert.ok(form.get("client_id") === pi.clientId, "Roam sends pi's Google client id");
	assert.ok(form.get("client_secret") === pi.clientSecret, "Roam sends pi's Google client secret");
}
