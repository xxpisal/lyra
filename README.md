<div align="center">

```text
  ██╗     ██╗   ██╗██████╗  █████╗ 
  ██║     ╚██╗ ██╔╝██╔══██╗██╔══██╗
 ██║      ╚████╔╝ ██████╔╝███████║
 ██║       ╚██╔╝  ██╔══██╗██╔══██║
███████╗   ██║   ██║  ██║██║  ██║
╚══════╝   ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝
```

### ✦  L Y R A  ·  リ ラ  ✦
**BEST RESULT AI CODING AGENT**

*Precision over noise. Verified code over blind generation.*
*One constellation router commanding nine specialized minds — built on [Pi](https://pi.dev).*

[![Version](https://img.shields.io/badge/lyra-v1.0.5-ff4d94?style=flat-square&labelColor=11131b)](https://github.com/xxpisal/lyra/releases)
[![Built on Pi](https://img.shields.io/badge/engine-Pi%20Runtime-a63a72?style=flat-square&labelColor=11131b)](https://pi.dev)
[![Harnesses](https://img.shields.io/badge/constellation-9%20harnesses-6ee7b7?style=flat-square&labelColor=11131b)](#02--the-constellation-built-in-sub-harnesses)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19.0-7aa2f7?style=flat-square&labelColor=11131b)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-495266?style=flat-square&labelColor=11131b)](LICENSE)

```text
Idle     [✦·✧ lyra] [pi] [main !6]                       [18% · $0.04] [gpt-6.3-astra]
Working  [■■■■▪▪ 68%] [coding:edit (2/3)] [pi] [main !6]        [4.2s] [gpt-6.3-astra]
```

[Awakening (Install)](#01--awakening-installation) · [The Constellation](#02--the-constellation-built-in-sub-harnesses) · [Battle Formations](#03--battle-formations-slash-commands) · [Aegis Guardrails](#04--aegis-protocol-two-sided-guardrails) · [Grimoire (Config)](#05--grimoire-configuration--oauth)

</div>

---

> *"Why let one reckless monolith swing every blade at once, when a sharp strategist can read the field, summon the exact specialist, and verify every strike?"*
> — **Lyra Core Philosophy**

Most AI coding agents stuff every tool, prompt, and file into a single bloated loop — burning tokens, losing context, and shipping unverified slop.

**Lyra** (`リラ`) is a **Super Harness** engineered for **the best coding results**:
- **Direct Eyes, Gated Hands:** Lyra inspects files directly (`read`, `grep`, `find`, `ls`) inside its warm prompt cache for instant answers, while routing edits, builds, reviews, and audits to isolated specialist sub-harnesses.
- **Zero Context Amnesia:** Direct lookups and single-agent calls preserve full evidence; multi-phase chains pass crisp `<handoff_note>` scrolls so every stage starts clean.
- **Built-in Backpressure:** Code is never trusted on faith — `coding` pairs with independent `verify` (tests/lint/build) and `reviewer` (abstraction & anti-slop critique) before reaching you.
- **Two-Sided Aegis Defense:** Outgoing destructive commands and code slop are blocked at `tool_call`; incoming prompt injections from logs, CVEs, or web pages are screened at `tool_result`.

---

## 01 · Awakening (Installation)

**Requirements:** Node.js `>= 22.19.0` and `git`. Pi is bundled inside `~/.lyra` — no separate install needed.

### macOS & Linux

```bash
curl -fsSL https://raw.githubusercontent.com/xxpisal/lyra/main/install.sh | bash
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/xxpisal/lyra/main/install.ps1 | iex
```

### Updating Lyra

```bash
lyra update
# force full dependency reinstall + model catalog refresh:
lyra update --full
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

Verify your summoning:

```bash
lyra --version
# lyra 1.0.5
```

### First Run & Sign-In

```bash
cd /path/to/your/project
lyra
```

Inside Lyra, run `/login` to connect your provider (Anthropic, OpenAI/Codex, GitHub Copilot, Google, or any custom OAuth 2.0 + PKCE provider), or export an API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.). Use `/logout` to disconnect.

You can also run Lyra directly as a Pi extension:

```bash
./pi-test.sh -e packages/super-harness/src/extension.ts
```

---

## 02 · The Constellation (Built-in Sub-Harnesses)

```text
                      ✦ User Request ✦
                             │
                             ▼
┌─────────────────────────────────────────────────────────────┐
│             LYRA — Super Harness Router (v1.0.5)            │
│  1. In context?          -> Answer directly (0 tools)       │
│  2. Quick 1-2 file edit? -> Direct gated read/edit/write    │
│  3. Broad / bash work?   -> Dispatch to specialist harness  │
│  • Auto-loads .pi/feature-map.json & .pi/decisions.json     │
└────────────────────────────┬────────────────────────────────┘
                             │
         ┌───────────────────┼───────────────────┐
         ▼                   ▼                   ▼
   Single / Chain      Parallel Fan-Out    Swarm + Triage
  (phased handoff)    (bounded workers)   (surface + pattern)
         │                   │                   │
         ▼                   ▼                   ▼
┌─────────────────────────────────────────────────────────────┐
│                 Isolated Sub-Harness Realm                  │
│  • Least-privilege tool loadout + auto fast-tier fallback   │
│  • Outgoing Aegis: permissionGate + anti-slop qualityGate   │
│  • Incoming Aegis: prompt-injection inputFirewall + 12k cap │
│  • Live token/cost budget + compaction + cache warming      │
└─────────────────────────────────────────────────────────────┘
```

Lyra commands **9 built-in specialists** and can synthesize new ephemeral or persistent domain harnesses on demand via `create_harness`:

| Star | Role | Tool Loadout | Guardrails | Tier |
|------|------|--------------|------------|------|
| `coding` | Software engineering, root-cause edits, builds, refactoring | `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls` | `block_destructive`, anti-slop `qualityGate` | `deep` |
| `research` | Read-only codebase exploration & architecture audits | `read`, `grep`, `find`, `ls` | `readonly_only`, `inputFirewall` (`flag`) | `fast` |
| `verify` | Independent build, lint, typecheck, and test proof (no edits) | `read`, `grep`, `find`, `ls`, `bash` | `block_destructive` | `balanced` |
| `reviewer` | Backpressure code review for abstraction decay & complexity | `read`, `grep`, `find`, `ls`, `bash` | `block_destructive`, `inputFirewall` (`flag`) | `balanced` |
| `statechart` | pstack state-machine modeling (states, guards, retries, races) | `read`, `grep`, `find`, `ls` | `readonly_only`, `inputFirewall` (`flag`) | `balanced` |
| `browser` | Live web inspection & browser automation via MCP tools | MCP browser tools + `read` | `block_destructive`, `inputFirewall` (`redact`) | `balanced` |
| `security` | Read-only CVE, advisory, log, and incident investigation | `read`, `grep`, `find`, `ls` | `readonly_only`, `inputFirewall` (`redact`) | `balanced` |
| `triage` | Swarm judge (`page_now`, `queue_review`, `clean_run`, `degraded`) | `none` | `readonly_only`, deterministic all-clear guard | `fast` |
| `general` | Pure reasoning, writing, planning, and Q&A | `none` | `readonly_only` | `fast` |

---

## 03 · Battle Formations (Slash Commands)

### Engineering Loops

| Command | Formation | Best For |
|---------|-----------|----------|
| `/factory <task>` | `scout` -> `implement` -> parallel `verify` + `reviewer` -> fix loop | Production features, schemas, APIs, long-lived code |
| `/prototype <task>` | Direct `coding` + quick smoke check | Fast experiments & low-expected-pain prototypes |
| `/phased <task>` | 3-phase chain (`scout` -> `implement` -> `verify`, `maxRetries: 1`) | Multi-step changes needing clean phase context |
| `/high-trust <task>` | `scout` -> `implement` -> `verify` -> fix until green | High-confidence bug fixes and refactors |
| `/pstack <flow>` | `statechart` -> `check_statechart` -> Mermaid `stateDiagram-v2` | Modeling retries, timeouts, UI flows, and race conditions |
| `/swarm <goal>` | Parallel surface + cross-surface pattern agents -> `triage` judge | Post-deploy checks, CVE audits, incident triage |

### Constellation & Project Commands

| Command | Action |
|---------|--------|
| `/harnesses` | List all registered sub-harnesses (built-in, user, project, ephemeral) |
| `/harness <id \| auto>` | Pin routing to one specialist (`/harness auto` returns to auto-routing) |
| `/promote <id> [user \| project]` | Persist an ephemeral harness to `~/.pi/agent/harnesses/` or `.pi/harnesses/` |
| `/audit` | Detect duplicate or overlapping harnesses to keep the roster sharp |
| `/decisions` | Inspect architectural decisions recorded in `.pi/decisions.json` |
| `/features` | Inspect the project's feature map in `.pi/feature-map.json` |
| `/undo` | Restore the workspace to the git checkpoint taken before the last mutating sub-harness run |
| `/learn <rule>` | Save a 1-line project convention into `.pi/decisions.json` for future sessions |
| `/budget [usd \| off]` | View or set a hard session USD spend cap (`LYRA_MAX_COST_USD`) |
| `/providers [reset]` | View authenticated provider health (`ok` / `cooldown` / `exhausted`) and failover order |
| `/login` / `/logout` | Manage provider OAuth & API credentials |

### Example Invocations

```text
/pstack checkout payment flow with retries and timeout
/factory add rate limiting to the login endpoint
/swarm investigate post-deploy 500 error spike across auth and API logs
/prototype test a compact diff viewer behind a feature flag
/audit
```

### Router Tools

| Tool | Role |
|------|------|
| `invoke_harness` | Execute sub-harnesses in `single`, bounded `parallel`, or phased `chain` mode (`{previous}`, `{handoff_notes}`, `maxRetries`) |
| `create_harness` | Synthesize a new specialized sub-harness on demand (ephemeral or saved) |
| `promote_harness` | Promote an ephemeral sub-harness to persistent disk storage |
| `delete_harness` | Remove an ephemeral or saved sub-harness (built-ins stay protected) |
| `list_harnesses` | Inspect registered sub-harnesses and their tool loadouts |
| `run_swarm` | Fan out `surfaceTasks` + `patternTasks` into a deterministic `triage` judge |
| `audit_harnesses` | Score overlap across registered harnesses (domains, tools, descriptions) |
| `check_statechart` | Deterministically validate reachability, dead-ends, and edges; render Mermaid `stateDiagram-v2` |
| `record_decision` | Append an architectural decision (`expectedPain`, rationale, files) to `.pi/decisions.json` |
| `get_feature_map` | Read `.pi/feature-map.json` |

---

## 04 · Aegis Protocol (Two-Sided Guardrails)

Every sub-harness created via `create_harness` inherits safe defaults automatically (`applyBestPracticeDefaults`).

### Outgoing Shield (`tool_call`)
- **`permissionGate`**:
  - `readonly_only` — blocks `write`, `edit`, `bash`, `powershell`.
  - `block_destructive` — blocks destructive shell commands (`rm -rf`, `git reset --hard`, `git push --force`, `sudo`) and sensitive paths (`.env`, `.git/config`, SSH keys), plus custom regex rules.
  - `ask_first` — prompts for interactive confirmation before mutating tools.
  - `allow_all` — unrestricted.
- **`qualityGate`** (deterministic anti-slop checks on `write`/`edit`):
  - `blockUnsolicitedMarkdown` — blocks stray `.md` files (allows `README.md`, `CHANGELOG.md`, `AGENTS.md`, `CLAUDE.md`, or allowlisted patterns).
  - `blockZeroDelayTimers` — blocks `setTimeout(..., 0)` / `requestAnimationFrame` / `requestIdleCallback` timing hacks.
  - `blockLegacyPythonIdioms` — blocks Python 2 regressions (`class Foo(object):`, `"%s" % ...`).
  - `maxNestingDepth` — caps control-flow nesting depth (default `6`).
  - `maxFunctionLines` & `forbiddenImports` — optional function-size and module-boundary enforcement.

### Incoming Firewall (`tool_result`)
- **`inputFirewall`**: screens untrusted external text (CVEs, issues, web pages, logs) for prompt injections (`"ignore previous instructions"`, `"note to AI agents"`, secret exfiltration, pipe-to-shell, fake role overrides) plus custom `extraPatterns`:
  - `flag` — prepends an untrusted-data warning banner.
  - `redact` — replaces injected lines with `[REDACTED BY PROMPT INJECTION FIREWALL]`.
  - `block` — blocks the entire tool result.
- **`maxToolResultChars`**: caps oversized tool outputs at the source (default `12,000` chars).

---

## 05 · Grimoire (Configuration & OAuth)

### Model Tiering & Auto Fast-Fallback

`tier: "fast"` harnesses (`research`, `triage`, `general`) automatically pick a cheaper same-provider fast model (`haiku`, `flash`, `mini`, `nano`, `lite`) when no override is configured. You can also pin tiers explicitly:

```bash
export LYRA_MODEL_FAST="anthropic/claude-haiku-4-5"
export LYRA_MODEL_BALANCED="anthropic/claude-sonnet-4-5"
export LYRA_MODEL_DEEP="anthropic/claude-opus-4-5"
```

### Custom Sub-Harnesses
- **Global:** `~/.pi/agent/harnesses/<id>.json`
- **Project:** `.pi/harnesses/<id>.json` (trust-gated)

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

### Feature Map (`.pi/feature-map.json`) & Decisions (`.pi/decisions.json`)
- `.pi/feature-map.json` maps user-facing features to entry files and verification commands.
- `.pi/decisions.json` stores architectural decisions (`record_decision`) and surfaces them automatically in Lyra's system prompt.

### Custom OAuth 2.0 / PKCE Providers

Add any OAuth 2.0 + PKCE OpenAI-compatible provider to `~/.pi/agent/oauth-providers.json` to make it appear in `/login`:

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

## 06 · Banish (Uninstall)

**macOS & Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.sh | bash
# include --purge-all to also remove ~/.pi/agent/harnesses & oauth-providers.json:
curl -fsSL https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.sh | bash -s -- --purge-all
```

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.ps1 | iex
```

---

## 07 · Forge (Development & Testing)

```bash
npm install --ignore-scripts
npm --prefix packages/ai run hydrate-model-data
npm --prefix packages/super-harness run build
cd packages/super-harness && node ../../node_modules/vitest/dist/cli.js --run
npm run check
```

Super Harness source lives in [`packages/super-harness`](packages/super-harness).

---

<div align="center">

✦  *Crafted by **Pisal HENG** ([@xxpisal](https://github.com/xxpisal))*  ✦
*Built on **[Pi](https://pi.dev)** (`@earendil-works/pi-coding-agent`) by Mario Zechner / Earendil Works*
*MIT License*

</div>
