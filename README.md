<p align="center">
  <img src=".github/assets/lyra-og.png" width="900" alt="Lyra — AI coding agent for the terminal">
</p>

# Lyra

Lyra is a terminal coding agent built on [Pi](https://pi.dev). Ask a question about your code, trace a bug, or hand off a change to separate specialists for implementation, testing and review.

[![npm version](https://img.shields.io/npm/v/@pisal.inc/lyra?label=npm)](https://www.npmjs.com/package/@pisal.inc/lyra) [![License: MIT](https://img.shields.io/badge/license-MIT-526175)](LICENSE)

[Install](#install) · [First task](#first-task) · [Workflow](#walkthrough-prevent-a-duplicate-payment) · [Architecture](#how-lyra-works) · [Commands](#slash-commands) · [Technical guide](packages/super-harness/README.md)

## Install

```sh
npm install -g @pisal.inc/lyra
lyra --version
```

Use **Node.js 22.19.0 or newer** and npm on macOS, Linux or Windows. The npm package includes the Lyra runtime. The published version may lag behind this README, which describes the current source tree.

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-202832?style=flat-square&amp;logo=nodedotjs&amp;logoColor=83CD72" alt="Node.js">
  <img src="https://img.shields.io/badge/npm-202832?style=flat-square&amp;logo=npm&amp;logoColor=FF6565" alt="npm">
  <img src="https://img.shields.io/badge/Git-202832?style=flat-square&amp;logo=git&amp;logoColor=F87354" alt="Git">
  <img src="https://img.shields.io/badge/Docker-202832?style=flat-square&amp;logo=docker&amp;logoColor=58B5FF" alt="Docker">
  <img src="https://img.shields.io/badge/TypeScript-202832?style=flat-square&amp;logo=typescript&amp;logoColor=73B7FF" alt="TypeScript">
</p>

Node.js runs Lyra, npm installs it, and Git powers source installs and separate checkouts. Docker is optional for normal use. It runs sandboxed Night Shift tasks and installed CLI benchmarks. Lyra is written in TypeScript; your project doesn't have to be.

<details>
<summary><strong>Source installers</strong> — curl, wget or PowerShell</summary>

Install Git, Node.js and npm first. Use Bash on macOS or Linux, or PowerShell and Git for Windows on Windows. **Inspect [install.sh](install.sh) or [install.ps1](install.ps1) before piping it to a shell.** These shortcuts execute the current script from `main` with your permissions. To run exactly what you reviewed, download the script and run that local copy instead.

**macOS or Linux** — choose one:

```bash
curl -fsSL https://raw.githubusercontent.com/xxpisal/lyra/main/install.sh | bash
```

```bash
wget -qO- https://raw.githubusercontent.com/xxpisal/lyra/main/install.sh | bash
```

**Windows** — PowerShell:

```powershell
irm https://raw.githubusercontent.com/xxpisal/lyra/main/install.ps1 | iex
```

The scripts clone or update `~/.lyra`, install dependencies, prepare the model catalog and put a launcher in `~/.local/bin`. They can update your shell profile or Windows user `PATH`. Reopen the terminal if needed. Set `LYRA_HOME` and `LYRA_BIN_DIR` before installation to change those paths. Use a dedicated directory: reinstalling can discard local lockfile edits.

</details>

<details>
<summary><strong>Bun and Deno projects</strong> — keep Node.js installed</summary>

These are alternative ways to launch the Node.js CLI, not verified native Bun or Deno runtimes.

**Bun as package manager:** run `bun add -g @pisal.inc/lyra`, put Bun's global bin directory on `PATH`, then run `lyra --version`. Keep Node.js on `PATH` for the launcher.

**Deno task:** with Node.js and npm installed, add this task to `deno.json`:

```json
{
  "tasks": {
    "lyra": "npm exec --package=@pisal.inc/lyra -- lyra"
  }
}
```

Run `deno task lyra`. Review any npm install prompt. Deno starts npm; the resulting Node.js process runs with your shell permissions, not inside Deno's permission system.

</details>

<details>
<summary><strong>Manual source setup, updates and removal</strong></summary>

For development, clone into a fresh directory. Run these commands from the same terminal:

```sh
git clone https://github.com/xxpisal/lyra.git lyra-src
cd lyra-src
npm ci --ignore-scripts
npm --prefix packages/ai run hydrate-model-data
```

Run `./lyra.sh` on macOS or Linux, or `.\lyra.cmd` on Windows. To work in another project, launch the script by absolute path from that project. For a manual checkout, set `LYRA_HOME` to its absolute path before using the source updater. See [development checks](packages/super-harness/README.md#maintainer-commands).

| Installation | Update | Remove |
| --- | --- | --- |
| npm | `npm install -g @pisal.inc/lyra@latest` | `npm uninstall -g @pisal.inc/lyra` |
| Bun | `bun add -g @pisal.inc/lyra@latest` | `bun remove -g @pisal.inc/lyra` |
| Source installer | `lyra update` or `lyra update --full` | Review and run [uninstall.sh](uninstall.sh) or [uninstall.ps1](uninstall.ps1) from outside the checkout. |

Source updates **discard changes to `package-lock.json`** before a fast-forward pull. Other edits can block the update. `--full` forces dependency installation and a model catalog refresh.

Back up local work and check `LYRA_HOME` and `LYRA_BIN_DIR` before uninstalling. The scripts delete the launcher, **entire installation directory** and Lyra cache. The default `~/.lyra` may also contain your factory ledger and budget. For a manual clone, remove only your own checkout and launcher. Package removal does not clear Pi credentials.

The source uninstallers normally leave Pi settings alone. `--purge-all` (Bash) or `-PurgeAll` (PowerShell) also deletes custom harnesses and `oauth-providers.json` from the Pi agent directory. This is not a full account wipe.

</details>

## First task

Open a project you trust:

```sh
cd /path/to/project
lyra
```

Use `/login` to connect a provider, then `/model` to choose a model. If your provider supports API keys, you can instead set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` before starting Lyra. See [accounts](packages/super-harness/README.md#oauth-accounts) and [custom OAuth providers](packages/super-harness/README.md#custom-oauth-providers).

Try a question before making edits:

```text
Where does this project validate user input? Show the entry point and one test.
Cite file paths and line numbers. Don't change anything.
```

Check the cited files. Type `/` to browse commands, use `/control` to search and fill the editor without executing, or press `F1` for shortcuts. Model requests can cost money and send code or tool output to your provider. `/budget 5` sets a session limit of 5 USD based on observed usage, not a guaranteed billing ceiling.

## Walkthrough: prevent a duplicate payment

Suppose checkout times out, the customer retries, and the original payment succeeds late. Can both requests charge the order? In a project with a checkout flow, run these steps one at a time.

1. **Find the code.** Run `/graph search checkout`, then `/impact src/checkout.ts` using a path from the results. The scan suggests affected callers and tests; it doesn't run them.
2. **Model the failure.** Ask Lyra to draw the flow before editing:

   ```text
   /pstack Checkout payment: timeout after authorization, retry, then a late success callback
   ```

   Look for two paths to a charge. The `statechart` specialist maps events and conditions. `check_statechart` checks the proposed diagram for missing targets, unreachable states and dead ends. It can't prove that the code prevents a second charge.
3. **Define the expected behavior.** Run `/tdd Checkout retries must not charge the same order twice`. Review the failing test, the change and the rerun. For a larger change, use `/factory <task>` instead to request separate verification and review.
4. **Review the result.** Use `/changes` for captured edits and `git status` and `git diff` for the working tree. Inspect new files and actual test output. A worker returning a report doesn't mean the checks passed.

For a change that needs agreement first, use `/workflow guided`, then `/grill`, `/prd` and `/slice`. [Save the reviewed plan](packages/super-harness/README.md#plan-and-track-a-change) before approving it on `/board`. Approval alone doesn't execute tasks.

### Run a reviewed plan in the background

Start with a [sandbox](packages/super-harness/README.md#docker-provisioning), clean Git checkout and approved board. Use an idle, saved conversation in a trusted project with `/harness auto`. For example, to consider up to four independent `afk` tasks, two at a time:

```text
/autopilot on
/autopilot workers 2
/autopilot duration 45m
/autopilot preview 4
/autopilot run 4
/mission
```

Only `run` asks you to authorize the displayed tasks against the displayed commit. Review the criteria, models, fallback permissions and limits before confirming. [Autopilot](packages/super-harness/README.md#background-missions) stops after that selection or an unsuccessful wave. It does not pick up new work, restart on reopen, accept tasks or merge files. Inspect `/board` and `/workspaces list` before integrating changes yourself.

### Run factory from the shell

```sh
lyra factory --monthly-budget 100 "Prevent duplicate charges when checkout retries"
```

Headless factory requires a successful verifier report, reviewer approval and passing project checks by default. It runs detected checks **in your shell**. Missing checks also fail the run. Interactive `/factory` and `--no-verify-gate` skip the shell checks; a successful report alone is **unverified**. The monthly limit checks recorded spend before starting, not the final cost.

`lyra factory --issue 12 --dry-run` reads a GitHub issue using authenticated `gh` and checks the working tree. **Without `--dry-run`, a successful run with changes stages all changes, commits, pushes and opens a pull request.** See [factory checks and publication](packages/super-harness/README.md#headless-factory-and-session-caps).

## How Lyra works

```mermaid
flowchart TD
    Request[Your request] --> Router[Pi session with Lyra routing]
    Router --> Direct[Answer or use local file tools]
    Router --> Workers[One specialist, a sequence, or parallel workers]
    Workers --> Reports[Reports, evidence and usage]
    Direct --> Review[Your review]
    Reports --> Review
    Reports -->|Headless factory by default| Checks[Run project checks on the host]
    Checks --> Review
```

The parent model can search and edit files directly. It uses `invoke_harness` to delegate work or `run_swarm` to compare findings across several investigations. The nine built-in specialists have separate conversations and different tools:

| Specialists | Work and tools |
| --- | --- |
| `research`, `security`, `statechart` | Read and search files to trace code, investigate incidents or model behavior. |
| `coding` | Read, edit and write files; run shell commands. |
| `verify`, `reviewer` | Run checks or inspect the diff using file search and the shell. Neither has an edit tool, but shell commands can change files. |
| `browser` | Read files and use browser tools when available to the worker. |
| `triage`, `general` | Judge investigation reports or reason about a question without tools. |

Workers normally share your working directory. Tool policies screen calls and results, but **separate sessions and Git checkouts are not sandboxes**. [Night Shift](packages/super-harness/README.md#night-shift) requires a configured sandbox for each confirmed batch. See [security boundaries](packages/super-harness/README.md#security-boundaries), [custom specialists](packages/super-harness/README.md#harness-definitions) and [model selection](packages/super-harness/README.md#models-and-thinking).

## Slash commands

Browse the [curated menu](packages/super-harness/src/command-menu.ts) or search with `/control`. Expand a group below. Replace `<values>` and omit optional `[arguments]` when not needed. In multi-field examples, type the `|` separators literally.

<details>
<summary><strong>Sessions</strong> — start, branch, resume and undo</summary>

| Command | Purpose |
| --- | --- |
| `/new` | Start a fresh conversation. |
| `/resume` | Reopen a saved session. |
| `/session` | Show session details and statistics. |
| `/name <name>` | Rename this session. |
| `/tree` | Navigate branches of the conversation. |
| `/fork` | Start a branch from an earlier user message. |
| `/clone` | Duplicate the session at its current position. |
| `/compact [instructions]` | Summarize older messages to free context. |
| `/undo` | Restore the last available pre-delegation Git checkpoint. This can overwrite tracked edits and delete new untracked files. |
| `/quit` | Exit Lyra. |

</details>

<details>
<summary><strong>Models and providers</strong> — sign-in, reasoning, usage and limits</summary>

| Command | Purpose |
| --- | --- |
| `/login [provider]` | Connect a provider. |
| `/logout` | Remove a provider credential. |
| `/accounts`, `/accounts list` | Manage logins or inspect active accounts and priorities. |
| `/model [provider/model]` | Choose the session model. |
| `/thinking [level]` | Select a supported reasoning level. |
| `/scoped-models` | Choose models for quick switching. |
| `/providers [reset]` | Show provider status and fallback order or reset local observations. |
| `/health [reset]` | Alias for `/providers`; does not probe connectivity. |
| `/fallback`, `/fallback order <provider/id,provider/id>`, `/fallback on`, `/fallback off` | Inspect or configure replacement models. Review [destination and cost permissions](packages/super-harness/README.md#model-fallback) first. |
| `/usage [provider-id]` | Show local token counts and request supported live quotas. |
| `/budget`, `/budget 5`, `/budget tokens 50000`, `/budget off` | Inspect or limit session usage. `/budget monthly 100` saves a factory start limit; `/budget monthly off` clears it. |

</details>

<details>
<summary><strong>Specialists and execution</strong> — routing, background work and implementation</summary>

| Command | Purpose |
| --- | --- |
| `/harnesses` | List available specialists. |
| `/harness <id>`, `/harness auto` | Prefer one specialist or restore automatic routing. |
| `/promote <id> [scope]` | Save a temporary specialist to `user` or `project` storage. |
| `/agy status`, `/agy <task>`, `/agy on`, `/agy only`, `/agy off`, `/agy timeout 15m`, `/agy cancel` | Manage the [external Antigravity CLI](packages/super-harness/README.md#external-antigravity-cli). Every launch needs exact-task approval. Routing off still permits direct requests. Isolation and cost are unknown. |
| `/council <question>`, `/council cancel` | Confirm [two independent opinions and a judgment](packages/super-harness/README.md#council) using the selected model and an eligible fallback. Three potentially billable runs, no tools. |
| `/parallel status`, `/parallel limit 2`, `/parallel off`, `/parallel on` | Inspect, cap, serialize or restore concurrent workers. |
| `/tasks start <goal>`, `/tasks list`, `/tasks show <id>`, `/tasks cancel <id>` | Manage one background research job at a time. |
| `/dashboard show`, `/dashboard hide`, `/dashboard status` | Monitor workers and cost. `/dashboard web` starts a confirmed local view; keep its URL private and use `/dashboard stop` to close it. |
| `/prototype <task>` | Request a quick implementation and smoke test. |
| `/phased <task>` | Pass research findings to coding, then verification. |
| `/factory <task>` | Request implementation, independent checks, review and fixes. |
| `/swarm <goal>` | Investigate several areas in parallel and triage the findings. |

</details>

<details>
<summary><strong>Planning and quality</strong> — requirements, task board and Night Shift</summary>

| Command | Purpose |
| --- | --- |
| `/workflow status`, `/workflow recommend <task>` | Inspect planning state or ask for guidance. Choose `/workflow direct`, `/workflow guided` or `/workflow autonomous`. |
| `/grill <topic>`, `/grill`, `/grill status` | Start or continue a requirements interview, or inspect the brief. |
| `/prd [notes]`, `/prd set <text>`, `/prd status` | Draft, save or inspect a product requirements document. |
| `/slice [notes]`, `/slice set <JSON array>`, `/slice status` | Propose, save or inspect independently testable tasks. |
| `/board`, `/board show <id>`, `/board approve`, `/board accept <id>` | Check readiness and evidence, approve the plan or accept a task. Acceptance does not merge files. |
| `/tdd <target or taskId> [notes]` | Request a failing test, a minimal fix and a refactor with reruns. |
| `/qa [taskId or notes]`, `/qa checklist [taskId]` | Request quality evidence or print the checklist without a model. |
| `/architect <area or taskId> [focus]` | Request a read-only investigation of module design and tests. |
| `/autopilot on <goal>`, `/autopilot on`, `/autopilot off` | Save a new guided brief, switch an existing plan to autonomous mode, or leave autonomous mode. None starts work. |
| `/autopilot preview [count]`, `/autopilot run [count]`, `/mission` | Preview, confirm or monitor a fixed [background mission](#run-a-reviewed-plan-in-the-background). Use `/autopilot pause`, `/autopilot resume` or `/autopilot stop`. `/ghost` controls the same mission. |
| `/nightshift preview [count]`, `/nightshift run [count]` | Preview or confirm one sandboxed batch of 1–8 eligible tasks. Requires [setup](packages/super-harness/README.md#docker-provisioning) to run. |

</details>

<details>
<summary><strong>Workspace</strong> — changes, project context and monitoring</summary>

| Command | Purpose |
| --- | --- |
| `/changes`, `/timeline` | Review captured file edits from the last run or select a recent run. Shell changes may be missing. |
| `/pr draft` | Display a local summary of Git status and recent observed test commands, not a published PR or fresh checks. |
| `/watch checks`, `/watch ci`, `/watch status`, `/watch review`, `/watch stop` | Watch failed test tool calls, optionally including local CI events. Shares alert state with `/subscribe`; no polling or automatic fixes. |
| `/workspaces on`, `/workspaces off`, `/workspaces list` | Toggle separate parallel checkouts or find retained copies for manual integration and cleanup. |
| `/features` | Inspect `.pi/feature-map.json` for entry points and checks. |
| `/decisions` | Read decisions recorded in `.pi/decisions.json`. |
| `/pstack <flow>` | Request a checked Mermaid state diagram, rules and possible failure paths. |
| `/performance`, `/performance adaptive on`, `/performance adaptive off` | Review worker timing and cost or toggle adaptive routing. |
| `/subscribe checks`, `/subscribe report`, `/subscribe remind 15m` | Watch recognized failed test commands, report a CI failure manually or set a reminder. Use `/subscribe status`, `/subscribe review` or `/subscribe cancel`. No CI polling. |

</details>

<details>
<summary><strong>Memory and evaluation</strong> — conventions, recurring failures and benchmarks</summary>

| Command | Purpose |
| --- | --- |
| `/brain [topic]`, `/context` | Inspect a local JS/TS project map and matching private notes, or estimated context use and prompt cache counts. |
| `/forge skills`, `/forge skills save` | Review repeated tool sequences and optionally save a private, inactive checklist. |
| `/memory add <fact>`, `/memory lesson <text>`, `/memory search <topic>`, `/memory review` | Save or review private project notes. Relevant notes may reach the model. |
| `/sync [status\|on\|off\|login\|add\|list\|forget\|now]` | Opt-in local `node:sqlite` memory and $0 E2EE GitHub private-repo sync (OFF by default). |
| `/handoff export <goal>`, `/handoff inspect` | Export or verify a redacted, SHA-256-verified cross-device handoff packet. |
| `/learn <rule>` | Save a one-line project convention in `.pi/decisions.json`. |
| `/evaluate [coding]` | Save offline policy results or confirm a billable five-task coding evaluation. |
| `/insights [coding]` | Summarize failures across comparable runs. |
| `/lessons [coding]` | Show consecutive misses and suggested fixes. |
| `/improve [coding]`, `/improve verify [coding]` | Rank fixes or compare a trial with the saved baseline. Coding trials can cost money. |
| `/benchmark report`, `/benchmark history`, `/benchmark compare [50]`, `/benchmark installed [50] [claude]`, `/benchmark cancel` | Read results, compare 10 or 50 tasks, or stop further work. Runs can incur charges. [Installed comparisons](packages/super-harness/README.md#installed-clis) require external spending limits. |

</details>

<details>
<summary><strong>Security and recovery</strong> — trust, interrupted calls and review</summary>

| Command | Purpose |
| --- | --- |
| `/trust` | Save Pi's project trust decision for future sessions. |
| `/high-trust <task>` | Request scouting, implementation, verification and fixes. Does not grant permissions. |
| `/audit` | Find overlapping specialist definitions, not security events. |
| `/permissions status`, `/permissions agy deny`, `/permissions agy ask` | Block direct and routed AGY tasks or restore per-task prompting. Does not change shell or native tool permissions. |
| `/guardrails [status\|glossary\|rules\|check\|init [preset]]` | Inspect or initialize `.pi/contracts.json` domain glossary and 2-gate (`pre_tool`/`post_tool`) rules. |
| `/recovery inspect`, `/recovery smart`, `/recovery ack <id>`, `/recovery resume`, `/recovery discard` | Check interrupted calls, acknowledge inspected effects, confirm a follow-up or hide progress. [Inspect actual state first](packages/super-harness/README.md#recovery); a missing result does not mean failure. |

</details>

<details>
<summary><strong>Settings and utilities</strong> — appearance, shortcuts and sharing</summary>

| Command | Purpose |
| --- | --- |
| `/settings` | Open Pi settings. |
| `/appearance` | Choose a theme and adjust layout, icons and motion. |
| `/hotkeys` | Show keyboard shortcuts. |
| `/reload` | Reload extensions, shortcuts, skills, prompts, themes and context files. |
| `/copy` | Copy the last agent reply. |
| `/export [path]` | Export HTML by default or use a `.jsonl` path for session data. |
| `/import <path.jsonl>` | Import a session with its original ID and working directory. |
| `/share` | Share a session via Radius or a GitHub gist. Check for sensitive content first. |
| `/changelog` | Read release notes. |
| `/bug [description]` | Report a bug to the Pi developers. |

</details>

<details>
<summary><strong>Engineering tools</strong> — dependency scans, design, checkpoints, experiments and proof</summary>

| Command | Purpose |
| --- | --- |
| `/dna`, `/simulate` | Inspect test import paths and dependency risks, or estimate callers and candidate tests for a proposed change. No edits or test execution. |
| `/design demo`, `/design <brief>`, `/design feedback` | Try a fixed offline demo or confirm a billable text wireframe and revisions. Acceptance does not implement it. |
| `/heal` | Choose reproduction or approved repair for the current contract, or supply the same four fields as `/contract`. Uses `/proof` limits. |
| `/graph`, `/graph search <fragment>`, `/graph <file>` | Rank imported files, find paths or inspect imports and importers. |
| `/impact <file>` | Trace direct and indirect importers and suggest relevant tests. |
| `/architecture` | Report cycles and direct import bans from `.pi/architecture.json`. Unlike `/architect`, this is a local scan. |
| `/checkpoint save <name> <milestone>`, `/checkpoint recover <name>` | Save a pointer to committed `HEAD` only, or recover it in a separate checkout. Also supports `list`, `show <name>` and `forget <name>`. |
| `/browser-test` | Confirm one navigation and snapshot against 1–6 expectations. Requires active browser navigation and snapshot tools. |
| `/alternatives` | Compare two approaches in separate checkouts of the same clean Git commit. Review and integrate manually. |
| `/contract` | Define a goal, source file, Node test and acceptance criterion. Inspect with `/contract status` or remove with `/contract clear`. |
| `/proof repro`, `/proof fix`, `/proof status`, `/proof cancel` | Reproduce the agreed failure or try up to two approved fixes. A passing rerun covers only that test. Cancellation does not undo changes. |

The [dependency scans](packages/super-harness/README.md#inspect-dependencies-and-quality) follow literal relative JS/TS imports. Aliases, computed imports and skipped files can hide dependencies.

**Examples with literal separators:**

```text
/simulate Round totals once | src/cart.ts | Line items sum to the displayed total
/browser-test http://localhost:3000/cart | Cart heading | Checkout button
/alternatives Speed up cart totals | Existing tests pass | Cache totals | Batch reads
/contract Fix addition | sum.mjs | sum.test.mjs | Two plus one is three
/proof repro
```

Use an idle, trusted interactive session. For [experiments](packages/super-harness/README.md#approved-experiments), review the proposed calls and use a disposable browser. Page content can reach the model. For [proof](packages/super-harness/README.md#reproduce-one-failure), use existing project-relative JS/TS files and a Node `.test` or `.spec` file. Tests run **without a sandbox**. Approve sharing, edits and reruns separately.

</details>

## Further reading

The [Lyra technical guide](packages/super-harness/README.md) covers [configuration](packages/super-harness/README.md#configuration), [budgets](packages/super-harness/README.md#budgets-and-ledger), [worker reports](packages/super-harness/README.md#worker-evidence-and-performance), [evaluation](packages/super-harness/README.md#evaluation) and [embedding Lyra in Pi](packages/super-harness/README.md#cli-and-api).

<img src=".github/assets/lyra-logo.svg" width="24" align="middle" alt="Lyra Pinwheel"> Created by [Pisal HENG](https://github.com/xxpisal) with contributions from Abell. Built on Pi by Mario Zechner and Earendil Works. [MIT license](LICENSE).
