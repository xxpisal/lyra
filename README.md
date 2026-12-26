# Lyra

**Lyra** is a Super Harness AI coding and operations CLI built on top of [Pi](https://pi.dev).

Instead of running one monolithic agent with every tool enabled, Lyra acts as a **top-level router and orchestrator**. It classifies each request, dispatches it to specialized domain **sub-harnesses** (or synthesizes new ones on demand), enforces two-sided guardrails, and passes concise handoff notes back to the lead session.

- **Author:** Pisal HENG ([@xxpisal](https://github.com/xxpisal))
- **Built on:** [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) by Mario Zechner / Earendil Works
- **License:** MIT

---

## Quick Install

Requires **Node.js 22.19+** and **git**.

### One-line install (macOS & Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/xxpisal/lyra/main/install.sh | bash
```

### One-line install (Windows PowerShell)

```powershell
irm https://raw.githubusercontent.com/xxpisal/lyra/main/install.ps1 | iex
```

### Manual install from source

```bash
git clone https://github.com/xxpisal/lyra.git ~/.lyra
cd ~/.lyra
npm install --ignore-scripts
npm --prefix packages/ai run hydrate-model-data
mkdir -p ~/.local/bin
ln -sf "$PWD/lyra.sh" ~/.local/bin/lyra
```

Make sure `~/.local/bin` is on your `PATH`, then verify:

```bash
lyra --version
# lyra 1.0.0
```

### First run

```bash
cd /path/to/your/project
lyra
```

Inside Lyra, run `/login` to connect your AI provider (Anthropic, OpenAI, Google, GitHub Copilot, and more — or configure any custom OAuth 2.0 / PKCE provider).

### Uninstall

Removes the `lyra` binary/shim, everything inside `~/.lyra` (including `node_modules`, generated model data, and caches), and Lyra's cache folder:

**macOS & Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.sh | bash
```

**Windows PowerShell:**
```powershell
irm https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.ps1 | iex
```

To also remove saved custom harnesses and custom OAuth provider configs (`~/.pi/agent/harnesses` and `~/.pi/agent/oauth-providers.json`):

```bash
# macOS & Linux
curl -fsSL https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.sh | bash -s -- --purge-all
```

```powershell
# Windows PowerShell
$env:LYRA_PURGE_ALL="1"; irm https://raw.githubusercontent.com/xxpisal/lyra/main/uninstall.ps1 | iex
```

---

## Architecture

```
User Request
     │
     ▼
┌──────────────────────────────────────────────────────────┐
│                Lyra — Super Harness Router               │
│  Classifies task · Selects or synthesizes sub-harnesses  │
│  Reads .pi/feature-map.json & .pi/decisions.json         │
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
│  • Returns concise <handoff_note> to parent              │
└──────────────────────────────────────────────────────────┘
```

---

## Built-in Sub-Harnesses

Lyra ships with 9 specialized sub-harnesses and can create new ephemeral or persistent harnesses on demand (`create_harness` / `promote_harness`):

| ID | Role | Tools | Default Guardrails | Model Tier |
|----|------|-------|--------------------|------------|
| `coding` | Software engineering, edits, builds, refactoring (codebase ownership prompt) | `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls` | `block_destructive`, anti-slop `qualityGate` (no unsolicited `.md`, no zero-delay timers, no Python 2 idioms, max nesting depth 6) | `deep` |
| `research` | Read-only codebase exploration & architecture audits | `read`, `grep`, `find`, `ls` | `readonly_only`, `inputFirewall` (`flag`) | `fast` |
| `verify` | Independent verification (build, lint, typecheck, tests) without editing files | `read`, `grep`, `find`, `ls`, `bash` | `block_destructive` | `balanced` |
| `reviewer` | Backpressure code review for abstraction health, duplication, and complexity | `read`, `grep`, `find`, `ls`, `bash` | `block_destructive`, `inputFirewall` (`flag`) | `balanced` |
| `browser` | Web inspection & browser automation via MCP browser tools | MCP browser tools + `read` | `block_destructive`, `inputFirewall` (`redact`) | `balanced` |
| `security` | Read-only security & SRE investigation (advisories, logs, configs) | `read`, `grep`, `find`, `ls` | `readonly_only`, `inputFirewall` (`redact`) | `balanced` |
| `statechart` | pstack-style state-machine modeling (user-visible transitions, invariants, edge cases) | `read`, `grep`, `find`, `ls` | `readonly_only`, `inputFirewall` (`flag`), `check_statechart` validator | `balanced` |
| `triage` | Swarm judge correlating surface & pattern reports into urgency buckets | `none` | `readonly_only`, deterministic all-clear guard (`degraded` if any source failed) | `fast` |
| `general` | General writing, reasoning, planning, and Q&A | `none` | `readonly_only` | `fast` |

---

## Interactive Commands

| Command | Description |
|---------|-------------|
| `/factory <task>` | Full software-factory loop: `scout` -> `implement` -> parallel `verify` + `reviewer` backpressure -> fix until clean |
| `/prototype <task>` | Low-ceremony fast prototype mode for low-expected-pain experiments |
| `/phased <task>` | 3-phase handoff workflow (`scout` -> `implement` -> `verify`, with `maxRetries: 1`) |
| `/high-trust <task>` | Self-verifying loop (`scout` -> `implement` -> `verify` -> fix until all checks pass) |
| `/swarm <goal>` | Multi-surface + cross-surface pattern swarm routed through `triage` (`page_now`, `queue_review`, `clean_run`, or `degraded`) |
| `/statechart <flow>` | Model and deterministically validate a pstack-style Mermaid `stateDiagram-v2` before implementing or reviewing |
| `/harnesses` | List all built-in, user (`~/.pi/agent/harnesses/`), project (`.pi/harnesses/`), and ephemeral sub-harnesses |
| `/harness <id \| auto>` | Pin routing to a specific sub-harness or return to automatic routing |
| `/promote <id> [user \| project]` | Save a proven ephemeral sub-harness to disk for future sessions |
| `/audit` | Detect duplicate or heavily overlapping sub-harnesses so redundant ones can be pruned |
| `/decisions` | View architectural decisions stored near the code (`.pi/decisions.json`) |
| `/features` | View the project's user-facing feature map (`.pi/feature-map.json`) |
| `/login` | Authenticate with built-in or custom OAuth providers |

---

## Key Capabilities

### Two-Sided Guardrails
- **Outgoing (`tool_call`)**: `permissionGate` (`allow_all`, `readonly_only`, `block_destructive`, interactive `ask_first`) and deterministic `qualityGate` (blocks unsolicited Markdown files, zero-delay timer workarounds, legacy Python 2 idioms, deep nesting, oversized functions, and directory-boundary `forbiddenImports`).
- **Incoming (`tool_result`)**: `inputFirewall` screens untrusted external text (CVEs, GitHub issues, web pages, logs) for prompt-injection instructions (`flag`, `redact`, or `block`) before it enters the model's context, plus automatic result truncation (`maxToolResultChars`).

### Token Efficiency & Model Tiering
- Each sub-harness runs in an isolated session with its own compaction settings, prompt cache warming, tool-result truncation, and live token/cost budget.
- Route tiers to different models via environment variables:

```bash
export LYRA_MODEL_FAST="anthropic/claude-haiku-4-5"
export LYRA_MODEL_BALANCED="anthropic/claude-sonnet-4-5"
export LYRA_MODEL_DEEP="anthropic/claude-opus-4-5"
```

### Project Context Near the Code
- **Feature Map (`.pi/feature-map.json`)**: Maps user-facing features to entry files, verification commands, and proof criteria so agents share the same vocabulary and verification drivers.
- **Architectural Decisions (`.pi/decisions.json`)**: Records high-expected-pain decisions and rationale right next to the codebase via `record_decision` and surfaces them automatically in future sessions.

### Custom OAuth 2.0 / PKCE Providers
Add any OAuth 2.0 + PKCE OpenAI-compatible provider to `~/.pi/agent/oauth-providers.json` and it registers automatically in `/login`:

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

### Use as a Pi Extension

```bash
./pi-test.sh -e packages/super-harness/src/extension.ts
```

---

## Development

```bash
npm install --ignore-scripts
npm --prefix packages/super-harness run build
cd packages/super-harness && node ../../node_modules/vitest/dist/cli.js --run
npm run check
```

## Credits

Lyra is developed by **Pisal HENG** ([@xxpisal](https://github.com/xxpisal)) and built on top of [Pi](https://pi.dev) by **Mario Zechner / Earendil Works**. See [packages/super-harness](packages/super-harness) for the Super Harness source code and [LICENSE](LICENSE) for licensing details.
