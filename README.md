# Lyra Documentation

**Lyra** (`lyra` v1.0.1) is a Super Harness AI coding and operations CLI built on top of [Pi](https://pi.dev).

Instead of running one monolithic agent with every tool enabled, Lyra acts as a **top-level router and orchestrator**. It classifies each request, dispatches it to specialized domain **sub-harnesses** (or synthesizes new ones on demand), enforces two-sided guardrails, and returns concise handoff notes and verified results.

- **Repository:** [github.com/xxpisal/lyra](https://github.com/xxpisal/lyra)
- **Author:** Pisal HENG ([@xxpisal](https://github.com/xxpisal))
- **Built on:** [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) by Mario Zechner / Earendil Works
- **License:** MIT

---

## Table of Contents

1. [Installation](#installation)
2. [Quickstart & Authentication](#quickstart--authentication)
3. [Architecture](#architecture)
4. [Built-in Sub-Harnesses](#built-in-sub-harnesses)
5. [Slash Commands](#slash-commands)
6. [Orchestrator Tools](#orchestrator-tools)
7. [Two-Sided Guardrails & Anti-Slop Quality Gates](#two-sided-guardrails--anti-slop-quality-gates)
8. [Project Configuration Files](#project-configuration-files)
9. [Model Tiering & Token Efficiency](#model-tiering--token-efficiency)
10. [Custom OAuth 2.0 / PKCE Providers](#custom-oauth-20--pkce-providers)
11. [Uninstall](#uninstall)
12. [Development & Testing](#development--testing)
13. [FAQ](#faq)

---

## Installation

**Requirements:** Node.js `>= 22.19.0` and `git`. You do **not** need to install Pi separately — Lyra bundles the Pi runtime inside `~/.lyra`.

### macOS & Linux

```bash
curl -fsSL https://raw.githubusercontent.com/xxpisal/lyra/main/install.sh | bash
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/xxpisal/lyra/main/install.ps1 | iex
```

### Manual Install From Source

```bash
git clone https://github.com/xxpisal/lyra.git ~/.lyra
cd ~/.lyra
npm install --ignore-scripts
npm --prefix packages/ai run hydrate-model-data
mkdir -p ~/.local/bin
ln -sf "$PWD/lyra.sh" ~/.local/bin/lyra
```

Ensure `~/.local/bin` is on your `PATH`, then verify:

```bash
lyra --version
# lyra 1.0.1
```

### Updating Lyra

```bash
lyra update
# or force a full dependency reinstall + model catalog refresh:
lyra update --full
```

### Run as a Pi Extension

```bash
./pi-test.sh -e packages/super-harness/src/extension.ts
```

---

## Quickstart & Authentication

Start Lyra inside any project directory:

```bash
cd /path/to/your/project
lyra
```

Connect an AI provider using `/login` inside Lyra (supports Anthropic, OpenAI/Codex, GitHub Copilot, Google, and any custom OAuth 2.0 / PKCE provider), or export an API key in your shell (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.).

Credentials are stored in `~/.pi/agent/auth.json`. Use `/logout` inside Lyra to sign out or switch accounts.

---

## Architecture

```
User Request
     │
     ▼
┌──────────────────────────────────────────────────────────┐
│                Lyra — Super Harness Router               │
│  • Classifies task & selects or synthesizes sub-harness  │
│  • Loads .pi/feature-map.json & .pi/decisions.json       │
└──────────────────────────┬───────────────────────────────┘
                           │
        ┌──────────────────┼──────────────────┐
        ▼                  ▼                  ▼
  Single / Chain     Parallel Fan-Out    Swarm + Triage
  (phased handoff)   (bounded workers)   (surface + pattern -> judge)
        │                  │                  │
        ▼                  ▼                  ▼
┌──────────────────────────────────────────────────────────┐
│                 Isolated Sub-Harness Loop                │
│  • Least-privilege tool loadout                          │
│  • Outgoing tool_call gates: permissionGate + qualityGate│
│  • Incoming tool_result firewall: prompt-injection screen│
│  • Live token/cost budget + compaction + 12k truncation  │
│  • Returns concise <handoff_note> to lead router         │
└──────────────────────────────────────────────────────────┘
```

---

## Built-in Sub-Harnesses

Lyra includes 9 built-in sub-harnesses and can synthesize new ephemeral or persistent domain harnesses on demand:

| ID | Purpose | Tools | Default Guardrails | Model Tier |
|----|---------|-------|--------------------|------------|
| `coding` | Software engineering, edits, builds, refactoring (codebase ownership prompt) | `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls` | `block_destructive`, anti-slop `qualityGate` | `deep` |
| `research` | Read-only codebase exploration & architecture audits | `read`, `grep`, `find`, `ls` | `readonly_only`, `inputFirewall` (`flag`) | `fast` |
| `verify` | Independent verification (build, lint, typecheck, tests) without editing files | `read`, `grep`, `find`, `ls`, `bash` | `block_destructive` | `balanced` |
| `reviewer` | Backpressure code review for abstraction decay, duplication, and complexity | `read`, `grep`, `find`, `ls`, `bash` | `block_destructive`, `inputFirewall` (`flag`) | `balanced` |
| `statechart` | pstack state-machine modeling (states, events, guards, retries, invariants) | `read`, `grep`, `find`, `ls` | `readonly_only`, `inputFirewall` (`flag`) | `balanced` |
| `browser` | Web inspection & browser automation via MCP browser tools | MCP browser tools + `read` | `block_destructive`, `inputFirewall` (`redact`) | `balanced` |
| `security` | Read-only security & SRE investigation (CVEs, advisories, logs, configs) | `read`, `grep`, `find`, `ls` | `readonly_only`, `inputFirewall` (`redact`) | `balanced` |
| `triage` | Swarm judge sorting findings into `page_now`, `queue_review`, `clean_run`, or `degraded` | `none` | `readonly_only`, deterministic all-clear guard | `fast` |
| `general` | Writing, reasoning, planning, and Q&A without filesystem/shell tools | `none` | `readonly_only` | `fast` |

---

## Slash Commands

### Engineering Workflows

| Command | Workflow | When to Use |
|---------|----------|-------------|
| `/factory <task>` | `scout` -> `implement` -> parallel `verify` + `reviewer` -> fix loop | Production code, schemas, APIs, long-lived features |
| `/prototype <task>` | Direct `coding` + quick smoke check | Low-expected-pain experiments & throwaway prototypes |
| `/phased <task>` | 3-phase chain (`scout` -> `implement` -> `verify`, `maxRetries: 1`) | Multi-step tasks needing clean context per phase |
| `/high-trust <task>` | `scout` -> `implement` -> `verify` -> fix until all checks pass | High-confidence bug fixes and refactors |
| `/pstack <flow>` | `statechart` sub-harness -> `check_statechart` -> Mermaid `stateDiagram-v2` | Modeling complex UI flows, retries, timeouts, or concurrency bugs before coding |
| `/swarm <goal>` | Parallel surface agents + cross-surface pattern agents -> `triage` judge | Post-deploy checks, CVE/security audits, multi-surface investigations |

### Harness & Project Management

| Command | Description |
|---------|-------------|
| `/harnesses` | List all registered sub-harnesses (built-in, user, project, ephemeral) |
| `/harness <id \| auto>` | Pin routing to one sub-harness (`/harness auto` resets to automatic) |
| `/promote <id> [user \| project]` | Save a proven ephemeral sub-harness to `~/.pi/agent/harnesses/` or `.pi/harnesses/` |
| `/audit` | Detect duplicate or heavily overlapping sub-harnesses to prune redundant agents |
| `/decisions` | Display architectural decisions stored in `.pi/decisions.json` |
| `/features` | Display the user-facing feature map stored in `.pi/feature-map.json` |
| `/login` / `/logout` | Manage provider authentication |

### Examples

```text
/pstack checkout payment flow with retries and timeout
/factory add rate limiting to the login endpoint
/swarm investigate post-deploy 500 error spike across auth and API logs
/prototype try a dark theme toggle behind a feature flag
/audit
```

---

## Orchestrator Tools

Lyra exposes these tools to the top-level router session:

| Tool | Purpose |
|------|---------|
| `invoke_harness` | Run sub-harnesses in `single`, bounded `parallel`, or phased `chain` mode (`{previous}`, `{handoff_notes}`, `maxRetries`) |
| `create_harness` | Synthesize a new specialized sub-harness on demand (ephemeral or persisted to `user`/`project`) |
| `promote_harness` | Promote an ephemeral sub-harness to disk |
| `delete_harness` | Remove an ephemeral or saved sub-harness (built-ins are protected) |
| `list_harnesses` | Inspect all registered sub-harnesses and their tool loadouts |
| `run_swarm` | Execute parallel `surfaceTasks` + `patternTasks` -> `triage` judge with deterministic `degraded` guard on failed sources |
| `audit_harnesses` | Compare registered sub-harnesses (domains, tools, descriptions) and report overlap scores |
| `check_statechart` | Deterministically validate a statechart (unreachable states, dead-ends, undefined targets, duplicates) and render Mermaid `stateDiagram-v2` |
| `record_decision` | Append an architectural decision (`title`, `decision`, `rationale`, `expectedPain`, `files`) to `.pi/decisions.json` |
| `get_feature_map` | Read `.pi/feature-map.json` |

---

## Two-Sided Guardrails & Anti-Slop Quality Gates

Every sub-harness created via `create_harness` receives safe defaults automatically (`applyBestPracticeDefaults`).

### Outgoing (`tool_call`)
- **`permissionGate`**:
  - `readonly_only` — blocks `write`, `edit`, `bash`, `powershell`.
  - `block_destructive` — blocks destructive shell commands (`rm -rf`, `git reset --hard`, `git push --force`, `sudo`, etc.) and protected paths (`.env`, `.git/config`, SSH keys), plus custom regex rules.
  - `ask_first` — pauses for interactive user confirmation before running mutating tools; passes clear refusal feedback to the model if declined.
  - `allow_all` — unrestricted.
- **`qualityGate`** (deterministic anti-slop checks on `write`/`edit`):
  - `blockUnsolicitedMarkdown` — blocks creating random `.md` files (allows `README.md`, `CHANGELOG.md`, `AGENTS.md`, `CLAUDE.md`, or allowlisted patterns).
  - `blockZeroDelayTimers` — blocks `setTimeout(..., 0)`, `requestAnimationFrame`, and `requestIdleCallback` timing workarounds.
  - `blockLegacyPythonIdioms` — blocks Python 2 regressions (`class Foo(object):`, `"%s" % ...`) in `.py` files.
  - `maxNestingDepth` — blocks deeply nested control flow (default `6`).
  - `maxFunctionLines` — optional cap on single function body length.
  - `forbiddenImports` — enforces directory-boundary import rules with actionable diagnostics.

### Incoming (`tool_result`)
- **`inputFirewall`**: screens untrusted external text (CVEs, GitHub issues, web pages, logs) for prompt-injection attempts (e.g. `"ignore previous instructions"`, `"note to AI agents"`, `"install our MCP server"`, secret exfiltration, pipe-to-shell, fake role overrides) plus custom `extraPatterns`:
  - `flag` — prepends an untrusted-data warning banner.
  - `redact` — replaces matching injection lines with `[REDACTED BY PROMPT INJECTION FIREWALL]`.
  - `block` — blocks the entire tool result.
- **`maxToolResultChars`**: truncates oversized tool outputs at the source (default `12,000` chars) with guidance to request a smaller slice.

---

## Project Configuration Files

### Custom Sub-Harnesses
- **Global user harnesses:** `~/.pi/agent/harnesses/<id>.json`
- **Project harnesses:** `.pi/harnesses/<id>.json` (trust-gated)

Example (`~/.pi/agent/harnesses/sql-auditor.json`):

```json
{
  "id": "sql-auditor",
  "name": "SQL Migration Auditor",
  "description": "Audits Postgres migrations for lock hazards and unsafe DDL",
  "domains": ["postgres", "sql", "migrations"],
  "systemPrompt": "Inspect SQL migrations and flag table-rewrite or lock hazards.",
  "tools": { "kind": "preset", "preset": "readonly" },
  "tier": "fast",
  "permissionGate": { "kind": "readonly_only" },
  "tokenBudget": { "maxTotalTokens": 100000 }
}
```

### Feature Map (`.pi/feature-map.json`)
Maps user-facing features to entry files and verification commands so agents share the same vocabulary:

```json
{
  "features": [
    {
      "id": "auth-login",
      "name": "User Login",
      "userPath": "POST /api/login or /login page",
      "entryFiles": ["src/auth/login.ts"],
      "verifyCommand": "npm test -- test/auth/login.test.ts",
      "proofCriteria": "All login tests pass with exit code 0"
    }
  ]
}
```

### Architectural Decisions (`.pi/decisions.json`)
Recorded via `record_decision` and surfaced automatically into Lyra's system prompt on every turn so future sessions know why decisions were made.

---

## Model Tiering & Token Efficiency

Each sub-harness runs in an isolated session with its own compaction settings, prompt cache warming, tool-result truncation, and live `tokenBudget`.

Map logical tiers (`fast`, `balanced`, `deep`) to specific models using environment variables:

```bash
export LYRA_MODEL_FAST="anthropic/claude-haiku-4-5"
export LYRA_MODEL_BALANCED="anthropic/claude-sonnet-4-5"
export LYRA_MODEL_DEEP="anthropic/claude-opus-4-5"
```

---

## Custom OAuth 2.0 / PKCE Providers

Add any OAuth 2.0 + PKCE OpenAI-compatible provider to `~/.pi/agent/oauth-providers.json` and it appears automatically in `/login`:

```json
[
  {
    "id": "my-provider",
    "name": "My Provider (OAuth)",
    "baseUrl": "https://api.example.com/v1",
    "authorizationUrl": "https://auth.example.com/oauth/authorize",
    "tokenUrl": "https://auth.example.com/oauth/token",
    "clientId": "your-client-id",
    "scopes": ["openid", "offline_access"],
    "models": [{ "id": "my-model-1", "name": "My Model 1" }]
  }
]
```

---

## Uninstall

Removes the `lyra` binary/shim, everything inside `~/.lyra` (`node_modules`, generated model data, caches), and Lyra's cache directory:

**macOS & Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.sh | bash
```

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.ps1 | iex
```

To also remove saved custom harnesses and custom OAuth configs (`~/.pi/agent/harnesses` and `~/.pi/agent/oauth-providers.json`):

```bash
# macOS & Linux
curl -fsSL https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.sh | bash -s -- --purge-all
```

```powershell
# Windows PowerShell
$env:LYRA_PURGE_ALL="1"; irm https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.ps1 | iex
```

---

## Development & Testing

```bash
npm install --ignore-scripts
npm --prefix packages/ai run hydrate-model-data
npm --prefix packages/super-harness run build
cd packages/super-harness && node ../../node_modules/vitest/dist/cli.js --run
npm run check
```

Source code for the Super Harness package lives in [packages/super-harness](packages/super-harness).

---

## FAQ

- **Do I need to install Pi first?** No. Lyra bundles the Pi runtime inside `~/.lyra`.
- **Why am I already signed in after reinstalling?** Provider credentials are stored in `~/.pi/agent/auth.json` and preserved across reinstalls. Run `/logout` inside `lyra` to sign out.
- **How do I update Lyra?** Re-run the one-line install command — it pulls the latest `main`, updates dependencies, and refreshes model data.
