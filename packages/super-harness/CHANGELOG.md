# Changelog

## [Unreleased]

## [1.5.1] - 2026-12-30

### Fixed

- A fresh, single call to the built-in `research` harness can now inspect the workspace while earlier effects are pending. If interrupted, the inspection settles without adding another recovery lock. Lyra neither acknowledges nor replays earlier calls. Shell commands and writes remain blocked until you review and acknowledge the pending effects.

## [1.5.0] - 2026-12-30

### Added

- [Local voice input](README.md#local-voice-input) on macOS and Linux. Use Alt+V or `/voice` to dictate an editable draft with SoX and whisper.cpp. Choose English, Khmer or automatic detection. Esc cancels without sending.

## [1.4.2] - 2026-12-30

### Added

- **Adaptive replies** — Lyra chooses a format to fit the question: tables for comparisons, trees for architecture, numbered steps for instructions, and concise findings and verification results for code reviews.
- **Minimal Mint** — On supported dark themes, Lyra uses mint headings, muted table borders, and colored status symbols and severity labels in assistant replies. Code keeps its syntax highlighting.

## [1.4.1] - 2026-12-30

### Added

- **Live LLM Inline Prompt Suggestions**: Debounced, abortable inline ghost-text continuations while typing (`Tab` / `Right Arrow` to accept, prefix reuse without re-fetching, documented in `F1:SHORTCUTS`).

### Changed

- **Compact Open-Rules Composer**: Switched `LyraPromptEditor` to a compact 3-line layout with top and bottom horizontal rules and open sides, removing `+ @FILE`, `[↑]`, and `[STOP]`.
- **Minimal Model Footer**: Replaced `% CTX` on the right of the footer strip with the underlined uppercase short model name and thinking level; `F1:SHORTCUTS` and optional pinned mode remain on the left.

## [1.4.0] - 2026-12-30

### Added

- **Smart Intent Router (`/go`) & Command Routing**: Route plain-English goals directly to the right execution mode (`direct`, `worker`, `nightshift`, `speculative`, `council`, `proof`, `grill`, `sync`, `guardrails`, `handoff`) with one-step confirmation. Internal feature commands are hidden from the bare `/` menu while remaining live through `/go`, `/control`, and direct typing.
- **Two-Gate Domain Guardrails (`/guardrails`) & Provenance**: Enforce declarative `.pi/contracts.json` `pre_tool` and `post_tool` rules with one-command presets (`auth-billing-strict`, `monorepo-layers`, `migration-guard`), PROV-O provenance metadata on memory and decisions, and signed cross-device `/handoff` packets.
- **Zero-Cost Encrypted Memory Sync (`/sync`)**: Local `node:sqlite` unified memory with scopes (`local-only`, `user-sync`, `team-repo`), git-aware staleness invalidation, AES-256-GCM end-to-end encrypted GitHub Device Flow private-repo sync, and live recall in `/brain`.
- **Zero-Setup OS Sandbox & Reliability Guards**: Native OS sandboxing (`--nightshift-os-sandbox`, macOS `sandbox-exec` / Linux `bwrap`), scoped per-run worker scratch directories, live `ThrashDetector` circuit-breaker, `compiler_context` TypeScript/LSP queries, `executeSpeculative` best-of-N worktree execution, and post-diff mutation checks.
- **AIE Code Summit Verification Gates**: Friction & context-rot audit (`/friction`), causal evidence & context xray (`/xray`), immutable behavioral contracts (`immutable-contracts.ts`), and harness ablation benchmarks (`harness-ablation.ts`).
- **Next-Gen Terminal UI & File Attachments**: XL 34x14 Braille Pinwheel mark with `#67d4e8` compact `LYRA` wordmark, uppercase rounded composer with `+ @FILE` picker (`/attach`), short model + 5-level thinking indicator (`MIN`/`LOW`/`MED`/`HIGH`/`MAX`), and minimal footer (`F1:SHORTCUTS` + `% CTX`).

### Changed

- Default model selection in `packages/coding-agent` dynamically prefers the newest flagship model for each signed-in provider instead of hardcoded static picks.

## [1.3.0] - 2026-12-30

### Added

- Choose [direct, guided or autonomous work](README.md#engineering-workflow) per session branch with `/workflow`. Use `/grill`, `/prd` and `/slice` to turn requirements into testable tasks, then track dependencies, approvals and evidence on `/board`.
- [Night Shift](README.md#run-and-review-a-batch) previews ready tasks from an approved autonomous plan. Confirm one batch of up to eight nonconflicting tasks. Each runs in a separate checkout and must pass verification, review and project checks before human acceptance. Lyra never merges the changes for you.
- Configure a [local Docker image](README.md#docker-provisioning) with `--nightshift-docker-image` or `LYRA_NIGHTSHIFT_DOCKER_IMAGE`. Night Shift runs worker tools and checks without container network access and stops if isolation fails. Images can supply [offline Node dependencies](README.md#offline-node-dependencies). Model requests stay on the host.
- Use [`/graph`, `/impact` and `/architecture`](README.md#inspect-dependencies-and-quality) to trace imports, find related tests and flag dependency cycles or forbidden imports. `/qa checklist` lists the evidence to collect without calling a model.
- Define a failure with `/contract`, then use [`/proof`](README.md#reproduce-one-failure) to reproduce it and approve individual edits and reruns. Tests run on the host. [Approved experiments](README.md#approved-experiments) can inspect a local page or compare two implementations in separate checkouts.
- Save decisions and rejected approaches in [project memory](README.md#project-context-and-private-memory) and search by topic. [`/checkpoint`](README.md#file-changes-and-checkpoints) names a committed revision and can recover it in a separate checkout without changing your working tree.

### Changed

- Native workers count cache reads and writes toward [token budgets](README.md#budgets-and-ledger). When funds or tokens run low, Lyra asks for a final handoff and can reduce the output allowance or stop before another request.
- [Headless factory runs](README.md#headless-factory-and-session-caps) require explicit evidence of passing checks and reviewer approval after the last coding round. Skipping the shell gate leaves completion marked unverified.
- [`/recovery inspect`](README.md#recovery) shows recent progress and unresolved calls. After checking their effects, acknowledge each call and confirm `/recovery resume` to continue without replaying it.
- Prism Twilight replaces the five bundled Lyra themes. The [terminal welcome screen](README.md#terminal-controls) and local web dashboard now show the Pinwheel mark. The terminal hides it when space is tight or icons are off.

## [1.1.2] - 2026-12-29

### Added

- `/appearance` lets you choose a Pi theme and save Lyra preferences for icons, motion, specialist activity density, welcome logo, timestamps and transparent tool backgrounds across projects. Pi saves the theme separately. Reload Lyra after changing transparency.
- `/dashboard show` tracks Lyra and its specialists in the terminal, with current activity, elapsed time, tool calls, tokens and cost. `/dashboard hide` hides the panel. `/dashboard web` asks before starting a token-authenticated, read-only dashboard on the local machine. `/dashboard stop` or session shutdown stops the server.
- `/changes` shows per-file diffs for verified `edit` and `write` calls after a turn. Keep individual files or accept all without staging. Confirm a restore to recover an existing file's pre-edit contents, keep a local backup beside it and clear older `/undo` checkpoints. New files can only be kept. Lyra refuses stale or unsafe restores.
- `/tasks start <goal>` asks for approval before starting one read-only research task in the background. Use `/tasks list`, `/tasks show <id>` or `/tasks cancel <id>` to manage it. Results stay out of chat and the task stops when the session ends.
- `/memory lesson <fact>` asks before saving a non-sensitive project fact for recall on relevant turns. `/memory review` lets you reconfirm a fact to refresh its priority or confirm its removal.
- `/recovery continue` asks before sending a follow-up to verify the current state and resume the last user task on this branch. Finish pending work and acknowledge interrupted calls first. Lyra does not replay those calls.
- `/fallback cost` previews the configured models in ascending estimated cost for 10,000 uncached input tokens and 1,000 output tokens. Free local models come first, unknown or zero remote rates last. Confirm to change only the session order, not paid or cross-provider permissions.

### Changed

- Built-in tools, MCP calls, specialists and swarms now default to transparent views with a colored left rail for running, successful, warning, failed or cancelled calls. Expand compact previews with the configured shortcut. `ls` and `find` show entry counts and adapt to terminal width.
- Prompt, shortcut, streaming status and tool labels use uppercase without changing the case of paths, commands or results. Specialist activity shows how many workers are running in parallel.
- `/health` and `/providers` show the next eligible fallback when routing is enabled. Lyra tracks model and provider cooldowns separately and skips depleted models until their reported reset, without probing providers.
- Native specialists warn when the remaining token or dollar budget falls below their average usage for one turn. Concurrent requests reserve estimates against the shared budget. A fallback replaces the primary estimate, and reported usage counts for both attempts. Estimates are not guaranteed spending limits.

### Fixed

- A specialist can finish exactly at its token or cost cap, but cannot start another provider request with an exhausted budget.

## [1.1.1] - 2026-12-29

### Added

- Type `/` in the native editor to browse commands by category. Use the arrow keys to switch categories, type to search across them, or press Tab to insert a command. Nested menus support filtering and Escape to go back.
- The Lyra CLI bundles five themes: Catppuccin Mocha, GitHub Dark, Min Dark, Monokai and Tokyo Night. The idle logo follows the selected Lyra theme.
- Menus and tool activity use Nerd Font icons automatically in direct WezTerm and Ghostty sessions. Other terminals, tmux and screen default to Unicode. Set `LYRA_ICONS=nerd`, `unicode` or `off` to override.

- `/usage [provider]` shows active-branch token totals for all configured providers, including custom ones. On demand it checks Codex accounts and Claude subscription windows, OpenRouter key spending and limits, and DeepSeek balances. `/health` remains passive.
- `/agy <task>` requests a one-off Antigravity CLI task. Router access is off by default; `/agy on` and `/agy only` opt in for the session. Every launch requires interactive approval. `/agy cancel` stops outstanding requests.
- `/parallel off`, `/parallel limit <1-8>` and `/parallel on` control specialist concurrency across the session. AGY always runs exclusively.

### Changed

- The streaming status line shows the current action before its animation, with elapsed time, token count and the stop hint on the right. Waiting and running specialists animate independently. Set `LYRA_REDUCED_MOTION=1` to reduce motion.
- MCP alerts group servers that need sign-in and list configuration and connection failures separately.

## [1.1.0] - 2026-12-28

### Added

- `/fallback` configures an explicit session order for parent and sub-harness requests. `/health` (also `/providers`) shows passive limits, cooldowns and quota status without probing providers.
- `/recovery review` lists interrupted tool calls on the current branch. Verify their effects, then use `/recovery ack <id>` while idle to clear each block without replay.

### Changed

- Model fallback is opt-in, with at most one replacement before output. Remote targets require paid consent; changing provider or endpoint also requires cross-provider consent to send the conversation. Budget checks use estimates, not guaranteed spending limits.
- `/accounts` manages Pi's shared OAuth login alongside additional Lyra accounts and can remove invalid logins. Removing the shared login affects both Pi and Lyra. Codex account switching remains a separate opt-in. Additional credentials are stored in private plaintext files, not an OS vault.

## [1.0.10] - 2026-12-28

### Added

- Users who install `@pisal.inc/lyra` from npm can now add accounts through `/login` > **Sign in with an account** > **Add another account**. Use `/accounts` to open the same account manager directly.
- Codex failover is opt-in. Run `/accounts auto on` to let Lyra retry with another account on a confirmed usage limit before streaming starts.

## [1.0.9] - 2026-12-29

### Added

- Standalone npm package `@pisal.inc/lyra` (`npm install -g @pisal.inc/lyra`) that vendors the local workspace runtime.
- Interactive startup checks the latest GitHub Release and shows a quiet update notice under the idle LYRA subtitle.
- Unified `/login` account manager with `/accounts` shortcut. Supports multiple OAuth accounts per provider, switch/rename/priority/reauth/remove, and opt-in Codex failover on confirmed usage limits.

### Fixed

- The activity sanitizer test uses a complete SGR sequence so stripped edit diffs still keep visible text.
- `/accounts` and `/accounts list` show the Codex OAuth login from `/login` separately from managed accounts.
- `lyra update` and the installers discard local `package-lock.json` drift before `git pull --ff-only`, and install with `npm ci --ignore-scripts` so npm does not rewrite the lockfile.
- Live sub-harness activity now shows a static `working` label instead of a second spinner.

## [1.0.8] - 2026-12-28

### Added

- `/accounts` manages Codex OAuth logins and opt-in priority failover on account usage limits before streaming starts.
- Invoke and swarm results show bounded sub-harness tool activity, timing, and expanded edit diffs.
- Idle startup wordmark uses a six-row shaded LYRA mark with a red gradient. Narrow terminals keep the compact mark.

## [1.0.7] - 2026-12-28

### Changed

- Interactive header is a one-line status strip with cwd, context tokens, and calendar-month factory ledger spend. The footer is a quiet shortcut bar.
- Monthly factory USD cap is optional and user-configurable. The status strip shows spend alone when no cap is set.

### Added

- `/budget monthly <usd>` and `/budget monthly off` persist the monthly factory budget in `~/.lyra/budget.json`.
- `lyra factory --monthly-budget <usd>` overrides the monthly cap for one run.
- Idle startup screen shows a compact centered 3-row monochrome LYRA wordmark and version subtitle. The logo hides once the first message appears.
- Headless `lyra factory "<task>"` and print-mode `/factory` wait for the workflow, then exit `0` only when verification passes.
- Factory fix-loop cap (`LYRA_FACTORY_MAX_FIX_ROUNDS`, default 2) with an unverified summary when checks still fail.
- Session token cap (`LYRA_MAX_TOKENS`, `/budget tokens <n>`) that still stops `$0`-cost custom models.
- Single-model pin: `LYRA_DISABLE_FAST_FALLBACK=1` and `LYRA_PIN_THINKING=medium`.
- Headless factory runs a zero-token shell verify gate from `verify-detect.ts` (`--no-verify-gate` opts out).
- Monthly factory ledger at `~/.lyra/factory-ledger.jsonl` (`LYRA_LEDGER_PATH`) with optional hard caps `LYRA_MONTHLY_BUDGET_USD` and `LYRA_MONTHLY_MAX_TOKENS`.
- `lyra factory --issue <number>` creates `factory/issue-<number>`, runs the factory, and opens a PR with `Closes #<number>` (`--dry-run` skips mutation).

## [1.0.6] - 2026-12-27

### Added

- Offline harness checks (`/evaluate`, `/insights`, `/improve`) and opt-in `/evaluate coding` with five independently scored tasks.
- Failure memory (`/lessons`) and unsaved improvement trials (`/improve verify`).
- Context profiles, exact repeated-read shortening, and chain source freshness checks.
- A five-rule behavior spec. A limit stop discloses that partial output is not verified.
- Approval gate for proposed Lyra changes. Applying a change requires a matching approval.

### Changed

- Quality outranks cost in routing. High-cost tasks raise inherited reasoning by one step unless pinned.
- Compaction summaries keep the start and end of long command output and distinguish verified results from claims.
