# `@earendil-works/pi-super-harness` (Lyra)

The core Super Harness package powering **Lyra** (`lyra` v1.0.10) — a top-level router and orchestrator built on [Pi](https://pi.dev) that dispatches tasks to specialized domain sub-harnesses or synthesizes new ones on demand.

## Codex accounts

Run `/accounts add personal` and complete the browser sign-in. Repeat with a different alias and browser account for each login. Signing in again with the same identity updates its credentials, not its priority. The first account activates the pool for Codex. Select Codex with `/model` if necessary.

Use `/accounts auto on` to allow the same request and conversation to be sent to another account on a confirmed Codex usage limit. Only pool accounts authorized for the same project. `/accounts` shows the active alias (`*`), ranks and known cooldowns. `/accounts priority personal 1` sets a rank (lower first); `/accounts switch personal` selects manually. `/accounts auto off` stops automatic switching. `/accounts remove personal` removes a login; removing the last restores normal Pi authentication.

Lyra switches only before streaming starts and keeps the new account active. A reset makes an account eligible again; without a reported reset Lyra retries eligibility after one minute. If all accounts are limited, wait and ask Lyra to continue or choose another model. Credentials are stored as plaintext in the private `lyra-accounts/codex.json` under the agent directory. Protect that directory and its backups.

## Features

- **Dynamic Routing & Synthesis**: Built-in sub-harnesses (`coding`, `research`, `verify`, `reviewer`, `statechart`, `browser`, `security`, `triage`, `general`) plus on-demand creation (`create_harness`), persistence (`promote_harness`), and redundancy auditing (`audit_harnesses`).
- **Execution Modes**: Single, bounded parallel fan-out, phased-handoff chains (`{previous}`, `{handoff_notes}`, per-phase retries), and multi-surface + cross-surface pattern swarms with deterministic triage judging (`run_swarm`).
- **Two-Sided Guardrails**: Outgoing `permissionGate` + deterministic anti-slop `qualityGate` on `tool_call`; incoming prompt-injection `inputFirewall` (`flag`, `redact`, `block`) and result truncation on `tool_result`.
- **Context & Decisions**: Repo-local `.pi/feature-map.json` and `.pi/decisions.json`, live token/cost budgets (`LYRA_MAX_COST_USD`, `LYRA_MAX_TOKENS`), optional monthly factory caps (`/budget monthly <usd>`, `--monthly-budget <usd>`, `LYRA_MONTHLY_BUDGET_USD`, `LYRA_MONTHLY_MAX_TOKENS`), compaction, prompt-cache warming, and `fast`/`balanced`/`deep` model tiering. Headless `lyra factory "<task>"` waits for the workflow, runs a zero-token shell verify gate, and exits non-zero unless verification passes. `lyra factory --issue <n>` turns a GitHub issue into a branch and pull request.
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

## Headless factory and session caps

```bash
lyra factory "add rate limiting to the login endpoint"
```

`/factory` stops after 2 fix rounds by default (`LYRA_FACTORY_MAX_FIX_ROUNDS`). Headless runs then execute the detected typecheck/lint/test/build commands in the shell (0 AI tokens) and exit `0` only when those checks pass. Skip that gate with `--no-verify-gate`. Use `LYRA_MAX_COST_USD` / `/budget` for spend and `LYRA_MAX_TOKENS` / `/budget tokens <n>` when a custom model reports `$0` cost.

Each factory run appends to `~/.lyra/factory-ledger.jsonl` (`LYRA_LEDGER_PATH`). There is no default USD cap. Set one with `/budget monthly <usd>` (saved in `~/.lyra/budget.json`), `lyra factory --monthly-budget <usd>`, or `LYRA_MONTHLY_BUDGET_USD`. Precedence is CLI flag, then env var, then saved config. Before a headless run, Lyra sums the current calendar month and refuses to start when that USD cap or `LYRA_MONTHLY_MAX_TOKENS` is already reached.

Ticket to PR:

```bash
lyra factory --issue 12
lyra factory --issue 12 --dry-run
```

The runner requires a clean working tree, creates `factory/issue-12`, reads the GitHub issue with `gh`, runs headless factory, then commits, pushes, and opens a PR whose body includes `Closes #12`. `--dry-run` prints the plan and does not change git state.

Single-model medium effort:

```bash
export LYRA_DISABLE_FAST_FALLBACK=1
export LYRA_PIN_THINKING=medium
```

## Project memory and session controls

- `/memory add <fact>` saves a non-sensitive project fact, not an instruction. Use `/memory list`, `/memory forget <id>`, or `/memory clear`. Changes require confirmation. Lyra stores up to 32 facts (240 characters each) outside the checkout, keyed by working directory, and sends up to three topic matches to the model on ordinary turns.
- `/performance` summarizes the last 128 sub-harness runs (outcomes, latency, tokens, cost, context and repeated reads) alongside the latest virtual benchmark. Completion does not imply correctness.
- `/performance adaptive on|off` toggles routing advice for this session (default off). For routine, unpinned fast-tier tasks, Lyra may choose a compatible same-provider model after at least five comparable runs per model. The alternative must have completed every sampled run, averaged over 20% less time and cost no more.
- `/workspaces on|off` toggles separate Git checkouts for parallel workers this session (default off). Each starts at the same detached `HEAD`, without ignored files or initialized submodules. Setup requires a clean checkout, including no untracked files, and a temporary directory outside the repo. Failure stops dispatch rather than using the source checkout. These are not security sandboxes. Use `/workspaces list` before leaving the session; merge changes and remove retained directories manually.

**Recovery:** Rate limits, overload or exhausted quota can trigger a fallback model. `/providers` shows provider health and fallback order. Chain phases may retry failures up to `maxRetries` (default zero). Usage carries forward. To avoid repeating side effects, Lyra skips both failover and retries once a tool outside the read-only set starts. Policy blocks, cancellation and budget or turn limits also stop recovery. `/undo` restores the latest available Git checkpoint and can delete newly created untracked files.

## Benchmarks

**Both comparisons make paid provider calls after interactive confirmation.** Each runs 10 fixed tasks per side with the selected provider, model and thinking level. `/benchmark cancel` stops further work, not charges already incurred.

### Virtual replay

`/benchmark compare` compares a Pi-style baseline with a restricted Lyra replay (router prompt, guardrails and built-in specialists), **not stock installations**. The provider receives benchmark prompts and virtual tool results, not your project files or session history.

Check `/budget` first. Each side gets 12 requests, 50,000 tokens and 120 seconds per task, including delegates (240 requests total). Usage counts toward session spending. The budget is checked before each request; the last response can exceed the budget or token threshold.

`/benchmark`, `/benchmark report` and `/benchmark history` are offline. `.pi/benchmarks.json` keeps up to 30 complete replays with outcomes, regressions, usage, cost and timing, not prompts, files or transcripts. Reports compare matching runs; suggestions do not apply changes.

### Installed CLIs

`/benchmark installed` runs the actual `pi` and `lyra` CLIs in 20 fresh containers (120 seconds each). Supply the following before starting Lyra:

- **Runtime:** `docker` on `PATH` and a trusted local Linux Docker daemon on the default socket. The driver uses an empty Docker config, not your configured context or proxy settings.
- **Image:** Set `LYRA_BENCH_IMAGE` to a local image ID (`sha256:` plus 64 lowercase hex digits), not a tag. No pulls. Include `node`, `pi` and `lyra` on `PATH`, no credentials or `VOLUME` declarations. Both CLIs must work as UID/GID `10001:10001` with a read-only root and fresh, non-executable temporary mounts at `/workspace`, `/tmp` and `HOME` (`/home/trial`). Configure provider routing outside `HOME`; no host credentials are passed.
- **Network and spending:** Set `LYRA_BENCH_NETWORK` to a dedicated, named internal Docker network. Expose only a trusted provider proxy that accepts credential-free requests from the CLIs and **enforces external spending limits**. Docker's internal flag alone does not block peers or host services. The driver checks the flag, not proxy isolation or billing controls.

Installed mode refuses a finite session budget. Replay request and token limits do not apply; usage and cost are unknown and excluded from session accounting. Only the original fixture files are graded. Passes, regressions and container time (excluding grading) are displayed but not saved to replay history.

## Build & Test

```bash
npm --prefix packages/super-harness run build
cd packages/super-harness && node ../../node_modules/vitest/dist/cli.js --run
```

## Credits

- **Developer:** Pisal HENG ([@xxpisal](https://github.com/xxpisal))
- **Contributor:** Abell
- **Built on:** [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) by Mario Zechner / Earendil Works
