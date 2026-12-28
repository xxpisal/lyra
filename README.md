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

[![Version](https://img.shields.io/badge/lyra-v1.0.7-ff4d94?style=flat-square&labelColor=11131b)](https://github.com/xxpisal/lyra/releases)
[![Built on Pi](https://img.shields.io/badge/engine-Pi%20Runtime-a63a72?style=flat-square&labelColor=11131b)](https://pi.dev)
[![Harnesses](https://img.shields.io/badge/constellation-9%20harnesses-6ee7b7?style=flat-square&labelColor=11131b)](#02--the-constellation-built-in-sub-harnesses)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19.0-7aa2f7?style=flat-square&labelColor=11131b)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-495266?style=flat-square&labelColor=11131b)](LICENSE)

```text
~/lyra                                              9.5K / 500K · $12.40
›  Restyle the interactive TUI                                      05:52 PM
✦ Thought for 2.0s
┌──────────────────────────────────────────────────────────────────────────┐
│ › █                                                                      │
└──────────────────────────────────────── Grok 4.7 (medium) · factory ─────┘
  Shift+Tab:mode   Esc:cancel   Ctrl+O:shortcuts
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

**Requirements:** Node.js `>= 22.19.0`. The npm package vendors the Lyra runtime; a source install also needs `git`.

### npm

```bash
npm install -g @pisal.inc/lyra
```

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

`lyra update` discards local `package-lock.json` changes left by npm, then fast-forwards. Other local edits still block the pull.

### Manual Install From Source

```bash
git clone https://github.com/xxpisal/lyra.git ~/.lyra
cd ~/.lyra
npm ci --ignore-scripts
npm --prefix packages/ai run hydrate-model-data
mkdir -p ~/.local/bin
ln -sf "$PWD/lyra.sh" ~/.local/bin/lyra
```

Verify your summoning:

```bash
lyra --version
# lyra 1.0.7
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
│             LYRA — Super Harness Router (v1.0.7)            │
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
| `/factory <task>` | `scout` -> `implement` -> parallel `verify` + `reviewer` -> fix loop (max 2 rounds) | Production features, schemas, APIs, long-lived code |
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
| `/budget [usd \| tokens <n> \| monthly <usd> \| off]` | View or set a session USD/token cap, or a saved monthly factory budget (`/budget monthly 100`, `/budget monthly off`) |
| `/providers [reset]` | View authenticated provider health (`ok` / `cooldown` / `exhausted`) and failover order |
| `/login` / `/logout` | Manage provider OAuth & API credentials |

### Context profiling

Expand an `invoke_harness` result to see each specialist's largest single prompt (including cached tokens), successful `read` calls, repeated reads, and total and peak tool-result text lengths. Budget errors include the same counters. Text lengths count UTF-16 units, not tokens, and exclude images.

A repeat means a successful read used the same path, offset and limit as an earlier successful read in that attempt. It does not mean the content was unchanged. Retry and fallback attempts start fresh read histories; totals add across attempts and peaks keep the largest observation. The profile contains only numbers. It never suppresses a read or changes tool output.

### Reusing repeated reads

Specialists still execute every `read`. In the outgoing model request, Lyra can replace a duplicate text result of at least 1,024 characters with a short reference. The earlier full result must still be present, and the path, offset, limit and displayed text must match exactly. Changed content stays in full. Lyra keeps original tool results in the session and counts their full text in the profile, so `repeats` is not a savings estimate.

Reuse is limited to consecutive read-only batches. A new user message, another tool, an incomplete batch, an error, a truncation notice or a firewall warning breaks the chain. Lyra rebuilds matches for each request, so removing the original during compaction makes the next surviving result appear in full.

### Source checks between specialists

In a chain, cite a file in the handoff note with a relative path such as `src/auth.ts:42`. When the next specialist receives that note, Lyra checks up to four eligible files against the preceding phase's complete reads. The check compares the whole file, not the line number. Both phases must have read access without extra approval and use the same working directory.

- `Source matches` means the file matched the read text at handoff time. It does not verify the conclusion.
- `Recheck source` means the file changed or Lyra could not safely confirm a match.
- No status means unchecked. This includes older notes, partial reads, oversized files, and chains that request only `{previous_full}`.

Only the source status is added to the next prompt, not another copy of the file. The check uses an in-memory record of up to 16 recent files (16 KiB each) per attempt. No source cache is saved. Handoff text stays literal: placeholders inside a specialist's answer are not expanded again.

### Offline harness evaluation

Run `/evaluate` before a change, then run it again with the updated Lyra loaded. It checks read-only permissions, package installation policy, the input firewall, Markdown rules, token limits and handoff extraction. It compares against the previous run of the same suite and lists regressions and recoveries.

- `/insights` shows how often each check failed across comparable runs.
- `/improve` ranks current failures by frequency and suggests what to inspect. It does not edit code.

These commands do not call a model, run project scripts or score generated code. Only `/evaluate` writes history: `.pi/evaluations.json` holds the latest 30 runs with suite IDs, timestamps and failed check IDs. To keep history local in other projects, ignore that file and `.pi/evaluations.json.lock` in Git.

### Coding evaluation (opt-in)

`/evaluate coding` asks for confirmation before sending five fixed challenges to the selected model **in one request**. This can incur a charge. Lyra checks the estimated cost against the remaining session budget, but the actual charge can differ. The request includes no tools, conversation or project files.

| Challenge | What Lyra checks |
|---|---|
| Algorithm | Compute the length of overlapping intervals and supply accurate regression tests. |
| Debugging | Fix a transaction balance that counts retries twice or skips transaction ID zero. |
| Refactoring | Simplify nested shipping rules without changing fees at boundary values. |
| Architecture | Propose a checkout dependency graph with correct wiring, no cycles and no indirect dependencies from the core to the payment SDK. |
| Test generation | Write cache tests that detect four faulty implementations of expiry and overwrites. |

Each submitted JavaScript function runs in a separate QuickJS worker with time and memory limits. Lyra grades results, import edges and test cases independently. Reports show per-task scores and a total across 34 checks. An omitted section loses its own checks. These are focused examples, not an overall skill rating. The five-task `coding-v2` suite starts a new baseline; it never compares scores against single-task `coding-v1` runs.

`/insights coding` and `/improve coding` read saved results for the same suite, provider and model without another request. Coding runs share the 30-run history above and also record provider and model IDs. They do not store generated code or tests.

### Failure memory

`/lessons` lists offline checks that failed on at least two consecutive runs of the current suite. `/lessons coding` does the same for the selected provider, model and coding suite. Each entry includes the streak and a suggested fix. A pass clears that check's streak. Both commands read the project's existing 30-run history without making model calls or writing files.

For example, if `debugging.retry` fails twice in a row, Lyra can remind the model to check duplicate and reordered inputs. Normal conversations receive up to three built-in reminders, one per affected task. A completely failed task may be a missing answer, so it cannot trigger an automatic reminder. No stored text goes into these reminders, and they never change the benchmark prompt.

### Verify an improvement

- **Offline:** Run `/evaluate`, inspect failures with `/improve`, then make the fix and reload Lyra. Run `/improve verify` **before** saving another evaluation. It compares the loaded harness against the most recent saved baseline for that suite. It does not apply fixes.
- **Coding:** When `/lessons coding` shows recurring failures that qualify for automatic reminders, run `/improve verify coding`. Lyra previews the reminders and asks before one potentially billable request. The trial sends the same five tasks with those reminders as separate system instructions. It compares against the latest unguided result for that suite, provider and model.

Both trials report which targeted checks recovered, which still fail and whether any previously passing check regressed. New failures take priority over a higher total score. Trials do not write evaluation history or clear lessons. One run cannot establish that the change caused the result. Use `/evaluate` or `/evaluate coding` to save a fresh standard baseline.

### Example Invocations

```text
/pstack checkout payment flow with retries and timeout
/factory add rate limiting to the login endpoint
/swarm investigate post-deploy 500 error spike across auth and API logs
/prototype test a compact diff viewer behind a feature flag
/audit
```

Headless factory:

```bash
lyra factory "add rate limiting to the login endpoint"
lyra factory --monthly-budget 100 "add rate limiting to the login endpoint"
lyra factory --issue 12
lyra factory --issue 12 --dry-run
# or:
lyra --mode json -p "/factory add rate limiting to the login endpoint"
```

Headless runs exit `0` only when verification passes. After the agent loop, Lyra runs the detected project checks in the shell and trusts those exit codes (`--no-verify-gate` skips that step). A failed check, error, budget stop, token cap, monthly cap, or exhausted fix-round cap exits non-zero. Monthly spend is always logged to `~/.lyra/factory-ledger.jsonl`. The USD cap is optional: `--monthly-budget <usd>` overrides `LYRA_MONTHLY_BUDGET_USD`, which overrides the saved `/budget monthly` value. With none of those set, factory runs uncapped and the status strip shows spend only (for example `$12.40`).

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

Single-model medium effort (no automatic fast-tier downgrade):

```bash
export LYRA_DISABLE_FAST_FALLBACK=1
export LYRA_PIN_THINKING=medium
```

Select Grok 4.7 as the session model (`--model xai/grok-4.7` or your default). Pinning `LYRA_MODEL_FAST`, `LYRA_MODEL_BALANCED`, and `LYRA_MODEL_DEEP` to the same model ID also keeps every specialist on that model.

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
*Contributor: **Abell***
*Built on **[Pi](https://pi.dev)** (`@earendil-works/pi-coding-agent`) by Mario Zechner / Earendil Works*
*MIT License*

</div>
