# `@earendil-works/pi-super-harness` (Lyra)

The core Super Harness package powering **Lyra** (`lyra` v1.1.1) — a top-level router and orchestrator built on [Pi](https://pi.dev) that dispatches tasks to specialized domain sub-harnesses or synthesizes new ones on demand.

## OAuth accounts

Open `/accounts` or choose **Sign in with an account** in `/login`. Choose **Add another account**, select an OAuth provider, give the login a unique name (1–32 letters, digits, `_` or `-`) and complete sign-in. Select an existing account to switch, rename, set priority, reauthenticate with the same identity or remove it. Use `/accounts list` to see the active account (`*`) per provider, ranks and cooldowns. Use `/model` to select a model separately.

The first login for a provider with no stored credential becomes Pi's shared `/login` credential. **Removing that entry removes it from both Pi and Lyra.** Remove an invalid login through the manager. A stored API key is not overwritten: keep it or explicitly remove it with `/logout` before signing in with OAuth. Lyra stores additional credentials as plaintext JSON under `lyra-accounts/` in the agent directory, not in an OS vault. Protect the directory and its backups.

### Session usage and live quotas

Run `/usage` for all configured providers, including custom ones, or `/usage <provider-id>` to check only one. `/usage codex` selects `openai-codex`; `/usage gemini` selects `google`. **Current session** sums the tokens reported by assistant messages on the active branch, grouped by provider, not login. It includes providers used earlier on that branch. Zero means no tokens recorded. These counts are not account balances or estimates of quota remaining.

Only `/usage` requests these live values. `/health` stays passive.

- **Codex**: 5-hour and weekly remaining bars from `https://chatgpt.com/backend-api/wham/usage` for each valid, unexpired Codex OAuth login, including shared `/login`, paused and inactive accounts. `*` marks the active login.
- **Anthropic**: the same windows from `https://api.anthropic.com/api/oauth/usage` for the active Claude subscription OAuth login. Reset times for both providers use Phnom Penh (UTC+7), with `Today`, `Tomorrow` or the month and day.
- **OpenRouter**: active key spend, limit and limit remaining from `https://openrouter.ai/api/v1/key`. These are key limits, not account credit. OpenRouter OAuth issues a permanent key.
- **DeepSeek**: reported USD/CNY totals, granted and topped-up balances from `https://api.deepseek.com/user/balance`.

OpenRouter and DeepSeek accept direct stored keys or their matching standard API-key environment variable. Lyra skips unverified sources, command keys, templates, runtime overrides and custom provider configurations. Requests use fixed HTTPS URLs, reject redirects and time out after 10 seconds. A failed lookup does not hide session counts or other results. `/usage` never refreshes credentials, switches accounts or changes cooldowns. Reauthenticate expired logins in `/accounts`.

Gemini, OpenAI and Anthropic API keys, custom providers and other unsupported logins show session counts only. Check project or billing dashboards for remote limits. Pi's separate OpenAI ChatGPT login targets the Responses API and lacks a Codex account ID; Lyra does not forward that token to ChatGPT or request admin keys.

### Codex account switching

The direct commands `/accounts add personal`, `/accounts switch personal`, `/accounts priority personal 1` and `/accounts remove personal` target Codex. Automatic account switching is separate from model fallback and off by default. **Only enable `/accounts auto on` if every eligible account is authorized for this project's conversation.** This includes the current valid shared Codex login. If that login changes outside Lyra, enable auto again to include the replacement as a fallback. `/accounts auto off` stops automatic switching.

On a confirmed Codex usage limit (HTTP 429 with `usage_limit_reached`) before output, Lyra can send the same request and conversation to another ready account, lower rank first. It keeps the new account active and skips paused accounts until reset (one minute if no usable reset was reported). If none are ready, wait or select another model.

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
- `/performance adaptive on|off` toggles session routing advice (default off). For routine, unpinned fast-tier tasks, adaptive selection can only consider alternatives from an enabled fallback order on the same provider and endpoint. It does not authorize new destinations.
- `/workspaces on|off` toggles separate Git checkouts for parallel workers this session (default off). Each starts at the same detached `HEAD`, without ignored files or initialized submodules. Setup requires a clean checkout, including no untracked files, and a temporary directory outside the repo. Failure stops dispatch rather than using the source checkout. These are not security sandboxes. Use `/workspaces list` before leaving the session; merge changes and remove retained directories manually.

### External Antigravity specialist (`/agy`)

Install and sign in to the Antigravity CLI separately on a non-Windows host. Run `/agy` or `/agy status` to see the routing mode and executable path without launching the CLI or checking login or sandbox support. Lyra checks known install locations, not `PATH`. Set `LYRA_AGY_PATH` to select a trusted absolute executable path outside the workspace instead.

- `/agy <task>` requests one coding task without changing routing. Send a normal message in a saved session first so Pi can persist recovery entries. After approval, the task runs in the background. For example, `/agy Add a regression test for empty input in src/parser.ts` works even with routing **off** (the default).
- `/agy on` asks permission for the router to propose AGY for implementation. Explicit and pinned native requests stay native; restricted roles such as security, research, review and triage stay native too.
- `/agy only` asks permission to block native specialists and swarms, with no fallback. It does not turn restricted roles into AGY tasks.
- `/agy off` disables router access, not direct requests. Changing modes cancels outstanding AGY requests. `/agy cancel` cancels them without changing modes. Cancellation does not undo edits. If a launched direct or routed task is interrupted or fails, check the workspace and [review the unresolved call](#interrupted-tools) in `/recovery`.

**Every launch requires interactive approval** of the executable, current workspace and exact task. AGY uses its own login and may send workspace data externally, incur charges, run commands and edit files. The task is visible in process arguments. Lyra requests a sandbox but cannot guarantee isolation or control AGY's tools. Verify the result independently.

Use a fresh task of 1–4096 characters without credentials or leading flags. Lyra does not forward Pi credentials or the transcript, expand chain placeholders for AGY, or retry AGY phases. AGY requires `invoke_harness` enabled and rejects `cwd` and `sessionKey` overrides, isolated parallel batches, swarms, active factory runs and conflicting workspace writers. A finite session token or USD cap blocks launch. Lyra reports available token counts, not cost, and stops the CLI after five minutes or more than 512 KiB of combined output.

### Specialist concurrency (`/parallel`)

Run `/parallel` or `/parallel status` to inspect the session setting. `/parallel off` runs one specialist at a time. `/parallel limit 2` (or `/parallel 2`) allows two concurrent attempts across all requests, not two per batch. Limits range from 1 to 8. Lowering the limit lets running attempts finish. `/parallel on` restores the default: no session cap, with four workers by default per parallel batch.

AGY always runs alone. Once queued, it waits for active specialists to finish and later requests wait behind it. Both routing and concurrency reset to their defaults on session start and session tree navigation.

## Model fallback and health

`/fallback` shows this session's policy and order. Fallback is off by default. Set an explicit order using available physical models, replacing the placeholders below. Listing models grants no permissions.

```text
/fallback order <provider>/<id>,<provider>/<id>
/fallback on
/health
```

- `/fallback paid on` permits potentially billable targets. **All remote targets require this consent**, even if prices are unknown or listed as zero. Only loopback endpoints with all rates zero and no pricing tiers qualify without it.
- `/fallback cross-provider on` permits a different provider **or base URL**, even under the same provider name. The destination receives the conversation, which may include project files and tool results, using its own authentication. Approve only trusted destinations. A remote provider change requires both permissions.
- Use `off` instead of `on` to revoke either permission, or `/fallback off` to disable model fallback. Commands change the session only. `LYRA_DISABLE_FAST_FALLBACK=1` overrides enablement.

For startup defaults, set `models` (an array of `provider/id` strings), `enabled`, `allowPaid` and `allowCrossProvider` in the agent directory's `failover.json`. Corresponding environment overrides are `LYRA_FALLBACK_MODELS` (comma-separated), `LYRA_FALLBACK_ENABLED`, `LYRA_FALLBACK_ALLOW_PAID` and `LYRA_FALLBACK_ALLOW_CROSS_PROVIDER` (`1` or `true` enables a flag).

`/health` (also `/providers`) shows passive observations, reported remaining requests or tokens when available, model cooldowns, provider quota exhaustion and fallback order. It makes no probes; `ok` is not a connectivity guarantee. `/health reset` clears local health for available providers, not provider limits or account cooldowns.

Lyra chooses the first eligible target on a known cooldown, exhausted quota, rate limit or transient failure. It allows **at most one replacement model for that request**, even when it skips the original model. It does not change `/model`, restart a tool sequence or try the next model if the replacement fails. No switch after text, reasoning or tool output, on tool continuations, or for cancellation, authentication errors, policy refusals or context overflow. Explicit child model and tier bindings stay pinned.

Targets must fit the session's model scope, capabilities, context and remaining token and cost budgets. Lyra counts reported failed usage and estimates input plus the output allowance before switching. A finite USD budget can exclude unpriced remote models even with paid consent. **Estimates are not billing guarantees.**

## Interrupted tools

If a tool starts but its outcome is missing, Lyra blocks further potentially side-effecting calls on that session branch. For example, an interrupted shell command may already have pushed a commit.

1. Run `/recovery`, `/recovery status` or `/recovery review` to see running and unresolved calls, their IDs and recent outcomes.
2. Check the transcript and actual state (for example, the remote branch). A missing result does not mean the action failed.
3. Once idle, run `/recovery ack <id>` for each verified call. Acknowledgement records your review; it **never replays or undoes** the call. The branch journal stores opaque IDs, tool labels and states, not arguments or results.

Chain phases can retry eligible failures up to `maxRetries` (default zero). Usage carries forward. Tool execution, partial output, terminal routing failures, policy blocks, cancellation and budget or turn limits stop phase retries. `/undo` separately restores the latest available Git checkpoint and can delete newly created untracked files; it cannot reverse external effects.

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
