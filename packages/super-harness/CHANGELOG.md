# Changelog

## [Unreleased]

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
