# `@earendil-works/pi-super-harness` (Lyra)

The core Super Harness package powering **Lyra** (`lyra` v1.0.2) — a top-level router and orchestrator built on [Pi](https://pi.dev) that dispatches tasks to specialized domain sub-harnesses or synthesizes new ones on demand.

## Features

- **Dynamic Routing & Synthesis**: Built-in sub-harnesses (`coding`, `research`, `verify`, `reviewer`, `statechart`, `browser`, `security`, `triage`, `general`) plus on-demand creation (`create_harness`), persistence (`promote_harness`), and redundancy auditing (`audit_harnesses`).
- **Execution Modes**: Single, bounded parallel fan-out, phased-handoff chains (`{previous}`, `{handoff_notes}`, per-phase retries), and multi-surface + cross-surface pattern swarms with deterministic triage judging (`run_swarm`).
- **Two-Sided Guardrails**: Outgoing `permissionGate` + deterministic anti-slop `qualityGate` on `tool_call`; incoming prompt-injection `inputFirewall` (`flag`, `redact`, `block`) and result truncation on `tool_result`.
- **Context & Decisions**: Repo-local `.pi/feature-map.json` and `.pi/decisions.json`, live token/cost budgets, compaction, prompt-cache warming, and `fast`/`balanced`/`deep` model tiering.
- **Extensible Auth**: Generic OAuth 2.0 + PKCE provider loader (`~/.pi/agent/oauth-providers.json`).

## Quick Start

From the repository root:

```bash
./lyra.sh
```

Or run directly as a Pi extension:

```bash
./pi-test.sh -e packages/super-harness/src/extension.ts
```

See the [root README](../../README.md) for installation, commands, and configuration.

## Build & Test

```bash
npm --prefix packages/super-harness run build
cd packages/super-harness && node ../../node_modules/vitest/dist/cli.js --run
```

## Credits

- **Developer:** Pisal HENG ([@xxpisal](https://github.com/xxpisal))
- **Built on:** [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) by Mario Zechner / Earendil Works
