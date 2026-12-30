# Lyra technical reference

Lyra adds a router, specialist sessions and engineering workflows to Pi. This reference covers the native runtime in `@earendil-works/pi-super-harness`. For installation, sign-in and a first task with the `lyra` CLI, see the [root README](../../README.md).

| I want to… | Start here |
| --- | --- |
| Integrate Lyra or trace a tool call | [Architecture](#architecture) · [CLI and API](#cli-and-api) · [Specialists](#specialists) |
| Choose a command or model a flow | [Slash commands](#slash-commands) · [PStack](#pstack) · [Engineering workflow](#engineering-workflow) |
| Run checks or automate a change | [Factory](#headless-factory-and-session-caps) · [Night Shift](#night-shift) · [Background missions](#background-missions) · [Docker provisioning](#docker-provisioning) |
| Configure tools and limits | [Configuration](#configuration) · [Security boundaries](#security-boundaries) · [Models](#models-and-thinking) · [Budgets](#budgets-and-ledger) |
| Manage credentials and destinations | [OAuth accounts](#oauth-accounts) · [Custom providers](#custom-oauth-providers) · [Quotas](#usage-and-live-quotas) · [Model fallback](#model-fallback) |
| Investigate a run | [Recovery](#recovery) · [Worker evidence and performance](#worker-evidence-and-performance) |
| Measure a change | [Evaluation](#evaluation) · [Benchmarks](#benchmarks) · [Maintainer commands](#maintainer-commands) |

## Architecture

Pi owns the parent session, model access, transcript and tool lifecycle. Lyra registers an extension in that session. The router is the parent model with a routing policy, project context and tools, not a separate scheduling service. It can answer directly, use local tools or ask Lyra to run specialists. A specialist (also called a *sub-harness*) is a definition of a role, prompt, tool set, model preferences and limits.

```mermaid
flowchart TD
    CLI[lyra CLI] --> Pi[Pi session]
    Host[Embedding host] --> Pi
    Pi --> Ext[Lyra extension]
    Ext --> Router[Parent model and router tools]
    Router --> Direct[Direct tools with call gates]
    Router -->|invoke_harness or run_swarm| Runner[SubHarnessRunner]
    Registry[HarnessRegistry] --> Runner
    Runner --> Workers[In-memory Pi worker sessions]
    Workers -->|reports and usage| Router
    Ext -->|confirmed batch| Night[Night Shift executor]
    Night -->|sandbox tools| Runner
    Night --> Checks[Sandboxed project checks]
    Ext -->|headless factory after settlement| Gate[Host project checks]
```

The [extension](src/extension.ts) assembles the prompt and registers tools, commands, session hooks and accounting. The [registry](src/registry.ts) resolves definitions; the [runner](src/runner.ts) selects a model, creates child sessions with scoped tools and guardrails, and aggregates outcomes. Workers normally share the working directory, **not** the parent transcript. A separate conversation or Git checkout does not isolate a process from the host.

### CLI and API

| Entry point | Behavior |
| --- | --- |
| `lyra` (distributed as `@pisal.inc/lyra`) | [CLI wrapper](src/cli.ts) around Pi `main`. Adds themes, command menus and Lyra flags. Unless given an explicit tool-selection flag, it selects `read`, `grep`, `find`, `ls`, `edit` and `write` as parent built-ins. Shell work normally goes to a worker. |
| `@earendil-works/pi-super-harness/extension` | Default export: a Pi extension factory. Loading it in another Pi host does **not** apply the CLI's tool selection, argument rewriting, themes or menu setup. From the repository root: `./pi-test.sh -e packages/super-harness/src/extension.ts`. |
| `@earendil-works/pi-super-harness` | [Workspace API](src/index.ts): `createSuperHarnessExtension`, `HarnessRegistry`, `SubHarnessRunner`, `runSubHarness`, `runSwarm`, policy, statechart and sandbox helpers. Calling a runner directly does not run the CLI's factory gate or issue-to-PR workflow. |

Use the workspace package's [exports](package.json) when embedding. The [CLI packager](../../scripts/pack-npm.ts) produces a separate manifest with a vendored runtime. Pass the returned extension factory to the Pi host; importing the library alone does not register it.

```ts
import { createSuperHarnessExtension, HarnessRegistry } from "@earendil-works/pi-super-harness";

const registry = new HarnessRegistry({ cwd: process.cwd(), projectTrusted: false });
export default createSuperHarnessExtension({
  registry,
  onSubHarnessEvent(event) {
    if (event.kind === "done") console.log(event.result.harnessId, event.result.kind);
  },
});
```

A supplied `registry` takes precedence over registry construction options. `SuperHarnessExtensionOptions` also accepts `modelRuntime`, `settingsManager`, `modelTiers`, `agentDir`, `commandMenus` and `nightshiftSandbox`. The host owns the security of any injected sandbox. See [Night Shift](#night-shift) for its contract.

### Specialists

These are the nine [native presets](src/presets.ts), before overrides. **Inspect** means `read`, `grep`, `find`, `ls`. The token column is the preset's `maxTotalTokens`, not a reservation. A dash means no prompt-injection firewall is configured on that preset; secret redaction is separate.

| ID | Purpose | Requested tools | Permission gate | Firewall | Tier / tokens |
| --- | --- | --- | --- | --- | --- |
| `coding` | Implement, refactor, build | Inspect + `write`, `edit`, `bash` | `block_destructive` + quality checks | — | deep / 250k |
| `research` | Trace code and dependencies | Inspect | `readonly_only` | flag | fast / 160k |
| `verify` | Run independent checks | Inspect + `bash` | `block_destructive` | — | balanced / 100k |
| `reviewer` | Review the diff and return a verdict | Inspect + `bash` | `block_destructive` | flag | balanced / 100k |
| `statechart` | Model states, transitions and invariants | Inspect | `readonly_only` | flag | balanced / 120k |
| `browser` | Inspect web content | `read` + browser, Chrome or Playwright MCP patterns | `block_destructive` | redact | balanced / 160k |
| `security` | Investigate advisories, logs and incidents | Inspect | `readonly_only` | redact | balanced / 140k |
| `triage` | Judge swarm reports | None | `readonly_only` | — | fast / 60k |
| `general` | Reason, plan or write prose | None | `readonly_only` | — | fast / 80k |

`verify` and `reviewer` have no edit tools, but a shell can change files. A requested tool is not necessarily available: child sessions do not inherit the parent's Model Context Protocol (MCP) tools. For an active parent browser pair use [approved experiments](#approved-experiments). The registry also reserves `agy` for a separately approved external CLI, not a tenth native worker or a Night Shift executor.

### Router tools and dispatch

These are model-facing tools, not slash commands. The [tool schemas](src/extension.ts) and [TypeScript request types](src/types.ts) use different shapes.

| Tool | Contract |
| --- | --- |
| `invoke_harness` | Supply exactly one of `harnessId` + `task`, `tasks` for parallel work, or `chain` for ordered phases. The runner API instead takes `kind: "single"` with a task object, `kind: "parallel"` with `tasks`, or `kind: "chain"` with `steps`. |
| `run_swarm` | Run `surfaceTasks` and optional cross-surface `patternTasks` in parallel, then pass reports to a judge, normally `triage`. |
| `list_harnesses`, `audit_harnesses` | Inspect the catalog and detect overlap in domains, descriptions and tools. |
| `create_harness`, `promote_harness`, `delete_harness` | Register a definition, persist it to user or project storage, or remove it. Deleting a disk-backed definition removes its file; built-ins cannot be deleted. |
| `get_feature_map`, `record_decision` | Read project features or append a decision with rationale and expected cost of changing it. |
| `check_statechart` | Validate a proposed graph and render a Mermaid state diagram. |

A task names `harnessId` and `task`. Use `phase` for a readable label. An optional `sessionKey` requests reuse of a compatible, in-memory worker session for that harness; same-key access is serialized. It is not durable recovery. Omit the key for independent review. Isolated parallel batches reject `sessionKey` and `cwd` overrides.

**Chains.** By default, earlier `<handoff_note>` summaries precede the next task. A template can instead insert `{previous}` (last note), `{handoff_notes}` (all notes) or `{previous_full}` (last full output). Only the template is expanded. Without a tagged note, Lyra uses a bounded tail of the response. A failed or interrupted phase stops the chain. `maxRetries` defaults to zero; the tool accepts 0–5 per phase. Usage carries forward. Do not expect retries after tool execution, partial output, terminal routing errors, policy blocks, cancellation or budget/turn limits.

**Source freshness.** Cite a project-relative file in backticks, for example `src/auth.ts:42`. When forwarding the previous note, Lyra can compare up to four cited files against that phase's complete reads. Eligible phases share a directory and can read without extra approval; ephemeral definitions are excluded. The per-attempt record holds up to 16 files of 16 KiB each in memory. `Source matches` refers to the **whole file** at handoff, not the cited line or conclusion. `Recheck source` means changed or not safely confirmable. No status means unchecked, including older notes, partial reads and `{previous_full}` alone. Only the status is added, not another copy of the file. Treat [handoffs](src/handoff.ts) as leads, not instructions or proof.

**Swarms.** The [judge](src/swarm.ts) is a model. Its possible dispositions are `page_now`, `queue_review` and `clean_run`. Deterministic handling prevents an all-clear when a source failed or aborted: the result is `degraded` unless the judge calls for `page_now`. A missing verdict with otherwise complete sources defaults to `queue_review`.

## Slash commands

Type `/` in the Lyra terminal UI (TUI) for grouped commands. [`/control`](src/control.ts) shows the model and context estimate and lets you search or browse categories. Selecting a command replaces the editor text for review, **not execution**. Outside the TUI it lists commands instead. Some bare commands open a menu; use explicit subcommands to select an action. In the examples, `<…>` denotes a value to replace, `[…]` an optional argument, and `|` in a multi-field example a literal separator.

| Command | What it requests |
| --- | --- |
| `/prototype <task>` | Go directly to `coding`, then request a smoke check from `verify`. |
| `/phased <task>` | Chain `research` → `coding` → `verify`, asking for one eligible retry per phase. |
| `/high-trust <task>` | Consult the feature map, scout, implement, verify and request fixes and reruns for failures. |
| `/factory <task>` | Track implementation, verification and review reports under the [factory policy](#headless-factory-and-session-caps). |
| `/pstack <flow>` | Model a feature, flow or bug before changing it. |
| `/swarm <goal>` | Investigate multiple surfaces and common patterns, then triage the reports. |
| `/harnesses`, `/harness <id>`, `/harness auto` | List definitions, pin a preferred route or return to automatic routing. Explicit user requests take precedence in the routing prompt. |
| `/promote <id> [scope]`, `/audit` | Save a runtime harness to `user` (default) or `project` storage, or inspect catalog overlap. `/audit` does not read the security log. |
| `/tasks start <goal>`, `/tasks list`, `/tasks show <id>`, `/tasks cancel <id>` | Run one background `research` job at a time in the TUI. Results are session-local; model usage counts. |

The first six commands submit structured requests to the parent model. A requested sequence is not proof that every tool ran. Check the actual calls, [worker evidence](#worker-evidence-and-performance) and any separately enforced gate.

### External Antigravity CLI

[AGY](src/agy.ts) is an optional external writer, **not** a Pi model provider. Install and authenticate it separately on a non-Windows host. Lyra checks known installation paths or `LYRA_AGY_PATH` (absolute, trusted, outside the workspace), not `PATH`. `/agy status` checks discovery, routing, activity and timeout, not login or sandbox operation.

```text
/permissions status
/agy status
/agy timeout 15m
/agy Add a regression test for empty input in test/parser.test.ts
```

Use an idle saved conversation with `invoke_harness` enabled. **Each launch requires interactive approval** of the exact task, executable, workspace and timeout. The task is visible in process arguments. AGY can send workspace data externally, run commands and change files. Lyra requests a sandbox but cannot enforce internal permissions or measure cost. Finite session USD or token caps block launch. AGY runs exclusively, not as a factory phase or sandbox worker.

- `/agy on` permits coding proposals; `/agy only` blocks native specialists without substituting AGY for restricted roles. `/agy off` (default) disables routing, **not** direct `/agy <task>` requests. No automatic approval.
- `/permissions agy deny` blocks both paths and requests cancellation. `/permissions agy ask` restores per-task prompts subject to host policy. Denying while in `only` leaves native specialists blocked until `/agy off`. These [session controls](src/specialist-commands.ts) do not restrict the shell.
- `/agy timeout` shows the limit. Set whole `s`, `m` or `h` from 1 second to 1 hour; `/agy timeout default` restores 5 minutes. Changes do not retime active or awaiting-approval tasks. `/agy cancel` requests cancellation of pending and active tasks. Inspect the workspace and [recovery journal](#recovery) after failure or interruption.

### Council

Try `/council Should checkout retries reuse the original idempotency key?` in an idle TUI with `/harness auto`, native specialists and `invoke_harness` available. Select a model and configure [fallback](#model-fallback) with `/fallback order <provider>/<model-b>` and `/fallback on`. Both models must be available, healthy, in scope and eligible under the session budget. Remote models require paid consent, including the primary; a different provider or endpoint also needs cross-provider consent. These permissions affect ordinary routing too.

Review the exact question and destinations before confirming. [Council](src/council.ts) runs three potentially billable, tool-free sessions in sequence: each model gets the question independently, then the selected model gets the question and both answers for judgment. No project files, transcript or automatic model substitution. `/council cancel` requests cancellation. The synthesis is advice, not verification.

### PStack

```text
/pstack Checkout payment: timeout after authorization, retry, and a late success callback
```

The router asks `statechart` to read the implementation and identify states, events, guards, error paths and invariants. It then asks `check_statechart` to check the graph and present Mermaid `stateDiagram-v2`, invariants and possible bug paths. A useful review question here is whether a late callback can charge an already completed order twice.

For deterministic validation without a model, pass a `StatechartSpec` to `validateStatechart` and `renderStatechartMermaid` from the package API. Supply `name`, `initial`, `states` and `transitions` (`from`, `event`, `to`, optional `guard`); optionally add `terminalStates` and `invariants`. The [validator](src/statechart.ts) checks references, reachability, duplicate edges and nonterminal dead ends. It does not execute guards, prove invariants or test the implementation.

### Parallelism and workspaces

- `/parallel status` shows the session-wide limit. `/parallel off` serializes attempts. `/parallel limit 2` or `/parallel 2` sets a limit of 1–8 **across requests**. Lowering it lets active attempts finish. `/parallel on` restores no session cap; a parallel invocation still defaults to four workers. Session start and tree navigation reset the limit.
- `/workspaces on` gives parallel `invoke_harness` tasks separate shallow, detached checkouts of the same committed Git `HEAD` (up to eight tasks). Default: `/workspaces off`. The checkout must be clean, including no untracked files. The temporary directory must be outside the repository. Ignored files and initialized submodules do not come along. Setup failure stops dispatch.
- `/workspaces list` shows retained directories for the session. Review changes, integrate them and remove copies manually. These [checkouts](src/workspaces.ts) separate edits, not permissions. Do not use isolated copies to verify uncommitted edits in another tree.

### Local voice input

On macOS or Linux, install SoX (`rec`) and whisper.cpp (`whisper-cli`) on your PATH outside the workspace. Use a trusted multilingual whisper.cpp model (not an English-only `.en` model). No tools or models are downloaded automatically.

```sh
export LYRA_WHISPER_MODEL="$HOME/models/ggml-small.bin"
export LYRA_VOICE_LANGUAGE=auto  # or en for English, km for Khmer
lyra
```

Press **Alt+V** to record and again to stop, or use `/voice` (use the command on WSL, where Alt+V pastes). Allow microphone access for the terminal. **Esc** cancels recording or transcription. Recording stops after two minutes. Review the text appended to the current draft and press Enter to send it. Language detection and transcription quality depend on the model.

Audio and transcription stay local in a private temporary directory removed on completion, cancellation or normal shutdown. A forced termination may leave temporary files. Inline suggestions pause for dictated drafts; submitting the prompt sends its text to the selected provider as usual.

### Terminal controls

| Control | Effect |
| --- | --- |
| `F1` or `Alt+K` | Show shortcuts. `Shift+Tab` by default cycles the routing pin through auto, coding, research and reviewer, **not** workflow modes. `Alt+T` cycles thinking effort. |
| `/appearance` | Choose a Pi theme or save user-wide Lyra preferences for icons, motion, density, welcome screen, timestamps and transparency in `lyra-appearance.json` in the agent directory. |
| `/dashboard show`, `/dashboard hide`, `/dashboard status` | Inspect live activity since session start. `Alt+R` toggles the widget; `Alt+S` shows session context and budget. |
| `/dashboard web`, `/dashboard stop` | Confirm a read-only loopback server or stop it. Keep the displayed URL private: the fragment contains the access token. Hiding the widget does not stop the server. |

## Engineering workflow

[Plan and board](#plan-and-track-a-change) · [Dependency analysis and QA](#inspect-dependencies-and-quality) · [Single-test proof](#reproduce-one-failure) · [Experiments](#approved-experiments) · [Factory](#headless-factory-and-session-caps)

A **workflow mode** is branch-local planning state, separate from the specialist pin and the model. `/workflow status` shows mode, plan summary, approval, ready task count and a recommendation. `/workflow recommend <task>` evaluates a hint without changing anything. `/workflow help` lists connected commands.

| Mode | Use it for | What changes |
| --- | --- | --- |
| `/workflow direct` (default) | Clear lookups and small, low-risk edits | No planning ceremony required. Risk matters more than file count. |
| `/workflow guided` | Unclear requirements, API, schema, security or persistent-data changes | Work through an interview, requirements, slices and human review. |
| `/workflow autonomous` | A reviewed plan with independent unattended tasks | Enables [Night Shift](#night-shift) batches and [background missions](#background-missions). It neither approves nor runs them. |

Switch while idle with no pending messages or running board tasks. [Workflow state](src/flow/state.ts) follows the active Pi session branch, not the Git branch. No mode relaxes permissions, budgets or verification. Recommendations do not grant execution or publication authority.

### Plan and track a change

1. `/grill Normalize empty parser input` starts a repository-grounded interview, one unresolved question at a time. `/grill` continues; `/grill status` shows the brief. Replacing a brief clears its PRD and slices.
2. `/prd [notes]` requests a product requirements document (PRD). Review the draft, then save the intended text explicitly, for example `/prd set Empty input returns an empty list; valid records keep their order.` Inspect with `/prd status`.
3. `/slice [notes]` requests independently testable changes. Save reviewed JSON with `/slice set` and inspect it with `/slice status` or `/board show <id>`. For example:

```text
/slice set [{"id":"empty","title":"Handle empty input","criteria":["Empty input returns []","Existing ordering tests pass"],"dependsOn":[],"areas":["src/parser.ts","test/parser.test.ts"],"mode":"afk"}]
```

Use unique IDs matching `[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}`, nonempty `criteria` and `areas`, and acyclic `dependsOn` references. `afk` means eligible for unattended work within a confirmed batch; `human` reserves the task for a person. Saving a PRD or slices invalidates approval. Replacing slices also replaces their status and evidence.

[Board commands](src/flow/board.ts) do not call a model or execute tasks:

| Command | State or effect |
| --- | --- |
| `/board`, `/board status`, `/board show <id>` | Inspect readiness, dependencies, conflicts, criteria and evidence. |
| `/board approve`, `/board archive` | Approve the plan only, or exclude it from active work. |
| `/board review <id> [evidence]` | Move a human task to review. Unattended tasks must reach review through execution. |
| `/board accept <id> [evidence]` or `/board done <id> [evidence]` | Mark accepted work `done`. An `afk` task must be in `review`. This does not integrate files. |
| `/board block <id> [reason]`, `/board reopen <id> [reason]` | Record a blocker or return work to `todo`. |
| `/board evidence <id> <text>` | Append an observation to the task. |
| `/board qa <parentId> <title>` or `/board qa <JSON array>` | Add follow-up work. Review and approve the updated plan again. |
| `/board reconcile` | After confirming **all** workers stopped, block the entire orphaned running batch without replay. |

### Inspect dependencies and quality

- `/graph` ranks imported files. Try `/graph search parser`, then `/graph src/parser.ts` for imports and importers. `/impact src/parser.ts` follows direct and indirect importers and suggests tests and features. It does not run tests or measure coverage.
- `/architecture` reports cycles and direct import bans. Optional `.pi/architecture.json` accepts 1–64 file or directory pairs, for example `{"forbidden":[{"from":"src/core","to":"src/ui"}]}`. Violations are reported, not blocked.
- `/architect <area or taskId> [focus]` instead requests a read-only model investigation of module design, dependencies and test evidence.
- `/tdd <target or taskId> [notes]` requests a failing behavioral test, the minimum passing change and refactoring with observed reruns. `/qa [taskId or notes]` requests evidence for lint, types, tests, integration, runtime and human acceptance. Only a human signs off the last level. `/qa checklist [taskId]` prints the checklist without a model.

The [graph scanner](src/project-graph.ts) reads literal relative JS/TS references, including type imports. It skips hidden paths, symlinks and common output directories. Limits: 8,192 paths, 256 KiB per file and 64 MiB total. Aliases, package resolution, computed imports and skipped files can hide edges. Check partial-scan warnings and unresolved counts.

[Engineering tools](src/engineering-tools.ts) use the same scan in a trusted project. `/dna` reports import hubs, self or mutual imports, non-test imports of tests and files with no import path from indexed tests. `/simulate` takes a change, 1–16 comma-separated indexed paths and a criterion. It lists direct and indirect callers and candidate tests without editing, running checks or verifying the criterion.

```text
/simulate Normalize empty input | src/parser.ts, src/tokenizer.ts | Empty input returns an empty list
```

### Design previews

In an idle trusted TUI, `/design demo` opens a fixed offline Checkout or Preferences simulation. `/design Show checkout totals and a retryable error` instead requests a plain-text wireframe. Use `/design feedback` to accept the concept, discard it or revise it (three previews total). Each generation requires confirmation for one potentially billable tool-free turn with session and project context, including configured retries and fallback. No implementation or verification. Closing a draft does not erase chat history.

### Reproduce one failure

In a trusted, idle TUI, send a normal message in a saved session first so recovery entries can persist. Choose existing project-relative JS/TS files and a `.test` or `.spec` file runnable by Node's test runner.

```text
/contract Fix empty input | src/parser.ts | test/parser.test.ts | Empty input returns an empty list
/proof repro
```

`/heal` offers reproduction only or reproduction followed by repair using the current contract. To replace it and choose an action in one step, use `/heal Fix empty input | src/parser.ts | test/parser.test.ts | Empty input returns an empty list`. Both paths use the same proof approvals and limits below.

`/contract status` shows the agreement; `/contract clear`, session start and tree navigation clear it. The contract supplies context on related turns, not a general edit restriction. `/proof` defaults to `repro`. Each test needs approval and runs **unsandboxed** with your environment, filesystem and network access, with a 30-second timeout.

`/proof fix` starts its own reproduction. After an observed failure, approve sharing the failure and both files, each exact edit and each rerun separately. Each of at most two attempts allows up to four paid turns, reads of the two files and one edit to the source. A repeated failure stops the loop. A pass proves only the rerun. `/proof status` shows progress; `/proof cancel` may be unavailable during a foreground test and does not undo changes. See [proof workflow](src/proof-workflow.ts) and [Recovery](#recovery).

### Approved experiments

In an idle, trusted interactive session, review the proposed calls before confirming. Both [experiments](src/experiments.ts) can incur charges and restrict the parent to the approved calls in order, for at most five turns.

```text
/browser-test http://localhost:3000/cart | Cart heading | Checkout button
/alternatives Parse records | Preserve input order | Stream records | Buffer records
```

- **Browser:** Supply a loopback URL and 1–6 expectations. Requires a matching active `browser_navigate` and `browser_snapshot` pair, plain or MCP. One navigation and one snapshot cannot prove a button works. Use a disposable browser: scripts, redirects and cookies may be active, and page content goes to the model.
- **Alternatives:** Supply a goal, acceptance criterion and two distinct approaches. Two `coding` workers start from the same clean `HEAD` in separate checkouts even with `/workspaces off`. Session concurrency limits still apply. Workers have host permissions. Review the recommendation, checks and diffs; use `/workspaces list` for manual integration and cleanup.

### Headless factory and session caps

```bash
lyra factory "Add rate limiting to the login endpoint"
lyra factory --monthly-budget 100 "Add rate limiting to the login endpoint"
lyra --mode json -p "/factory Add rate limiting to the login endpoint"
```

The CLI rewrites `lyra factory <task>` to a print-mode `/factory` request. The [factory plan](src/factory.ts) labels acceptance items, asks `research` to map them to files and checks, then asks `coding` to implement prerequisites first. Run `verify` and `reviewer` together **after** coding, in the target checkout. Later coding invalidates both reports. `LYRA_FACTORY_MAX_FIX_ROUNDS` sets the number of additional coding rounds (default 2; 0 disables fixes).

| Evidence | Required for success |
| --- | --- |
| Worker reports | A verifier report with explicit zero exit evidence such as `npm run check: exit 0`, without failures, ambiguous exits or blockers. The reviewer must return one nonempty leading `<review verdict="approve">…</review>` block, optionally followed by a handoff. Missing approval, requested changes, interrupted implementation or a stopped run blocks success. |
| Headless project gate | After the agent settles, print and JSON modes run detected checks sequentially in the **host shell**, with inherited I/O and a 120-second timeout per command. No checks or a failed command means nonzero exit, even with good reports. These commands execute project code with your permissions, without a model call. |

By default, headless exit `0` requires both. Interactive `/factory`, `--no-verify-gate` or `LYRA_NO_VERIFY_GATE=1` skips only the shell gate. In reports-only mode, exit `0` or ledger `pass` means **unverified completion**; the ledger records `verification: "unverified"`. See [report parsing](src/worker-reports.ts) and [budgets](#budgets-and-ledger).

[Check detection](src/verify-detect.ts) examines the working directory, not every package in a monorepo. It selects Node scripts in order: `check`, the first of `typecheck`/`type-check`/`tsc`, `lint`, non-placeholder `test`, `build`. Lockfiles select pnpm, Yarn, Bun or otherwise npm. It also recognizes `Cargo.toml` (`cargo check`, `cargo test`), `go.mod` (`go vet ./...`, `go test ./...`) and mentions of Ruff, mypy or pytest in `pyproject.toml`. A feature-map command does not register a gate.

**GitHub issue to pull request.** `lyra factory --issue 12 --dry-run` checks for a clean tree and reads the issue with authenticated `gh`, but skips branch creation and execution. Without `--dry-run`, the [issue runner](src/factory-pr.ts) creates `factory/issue-12`, runs headless factory and, on success with changes, **stages all changes, commits, pushes to `origin` and opens a PR** with `Closes #12`. Inspect issue text and local ignore rules first. A failure can leave a branch or partial changes. `--dry-run` is not a preview mode for a free-text factory task. With `--no-verify-gate`, a reports-only success can still trigger publication.

## Night Shift

Night Shift executes **one confirmed batch** from the active board. It does not run continuously, accept work, commit, merge or push for you. Unlike ordinary parallel workers it requires both a separate Git checkout and a configured sandbox. Missing isolation blocks execution rather than falling back to host tools.

### Docker provisioning

The native CLI accepts an operator-prepared local image. Configure it **before** starting or resuming the session. This is separate from [installed benchmark](#installed-clis) configuration. Already provisioned? [Run and review a batch](#run-and-review-a-batch).

1. Use a trusted `docker` executable on `PATH` and a local Linux Docker daemon reachable on the default socket. Lyra uses an empty Docker config, not your context, registry credentials or `DOCKER_HOST`. The daemon must support `bind-recursive=disabled` and be able to mount the host temporary directory.
2. Prepare a trusted, credential-free image **without `VOLUME` declarations**. Put `sh`, Git, Node.js (for example Node 22.19+ or 24) and all offline project check tools on `PATH`. The `bash` tool runs `sh -c`. The image does not need Pi, Lyra, `rg` or `fd`. Ensure the host's non-root UID/GID, when available, can read the tools and write the checkout.
3. Use a repository with committed `HEAD`, a clean status including untracked files, and a temporary directory outside the repository. Check the local image and start Lyra:

```bash
git status --porcelain
git rev-parse --verify HEAD
docker image inspect lyra-sandbox:local --format '{{.Id}} {{json .Config.Volumes}}'
docker run --rm --pull=never --network=none --read-only --entrypoint=sh lyra-sandbox:local -c 'node --version && git --version'
lyra --nightshift-docker-image lyra-sandbox:local
```

Alternatively set `LYRA_NIGHTSHIFT_DOCKER_IMAGE=lyra-sandbox:local` before launching Lyra. For zero-Docker local isolation on macOS (`sandbox-exec`) or Linux (`bwrap`), launch with `lyra --nightshift-os-sandbox` or set `LYRA_NIGHTSHIFT_OS_SANDBOX=1` (network denied; writes restricted to the detached worktree and scratch dir). The CLI flag wins. An embedding host can pass `nightshiftSandbox: createDockerNightshiftSandbox({ image: "lyra-sandbox:local" })` or `createOsNightshiftSandbox()` to `createSuperHarnessExtension`. A custom [NightshiftSandbox](src/flow/execute.ts) must verify isolation with `check`, implement isolated `runCommand`, and supply `createTools` for the native runner or its own isolated `runHarness`. A checkout alone does not satisfy this contract.

#### Offline Node dependencies

For a project that requires local dependencies, prepare a self-contained Linux dependency tree matching the lockfile, architecture and runtime. For example, in a trusted image build context containing **only reviewed inputs**, add these lines to the prepared toolchain image's Dockerfile:

```dockerfile
COPY node_modules/ /opt/lyra/node_modules/
LABEL lyra.nightshift.node_modules="1"
```

The label opts in to a one-time copy inside the pinned container from `/opt/lyra/node_modules` to a new `/workspace/node_modules` **per task**, before worker access. Without the label Lyra skips provisioning. It does not mount host dependencies, run installers or lifecycle scripts, validate the lockfile or refresh the image. Rebuild it when dependencies change. Budget disk space for each copy and commit ignore rules for `node_modules/` so the checkout remains clean.

The source must be a readable real directory. An existing destination (including a symlink), broken, absolute or escaping links, special files or a failed copy block execution. Relative internal links such as `.bin` are preserved. External workspace links and separate per-package dependency trees are not provisioned.

### Run and review a batch

With a saved plan, review the tasks before approving. For the [parser example](#plan-and-track-a-change):

```text
/board show empty
/board approve
/workflow autonomous
/nightshift preview 1
/nightshift run 1
```

`/nightshift` defaults to preview. Preview dispatches nothing and does not prove Docker is usable. The optional count is 1–8, default 1, subject to `/parallel`. Selection takes `todo` tasks in board order with `mode: "afk"`, completed dependencies and no overlapping declared areas in the batch. Areas guide scheduling, not filesystem permissions.

The [batch controller](src/flow/nightshift.ts) requires an idle interactive session, no pending messages or running batch, an active approved autonomous plan and explicit confirmation. It rechecks the branch and selection after confirmation, then records tasks as `running` before dispatch.

Each task starts from a fresh shallow, detached checkout of committed `HEAD`. The executor detects checks before implementation, runs `coding`, then independent `verify` and `reviewer` workers, then the detected project checks in the sandbox. It checks that `HEAD` has not changed between stages. The factory fix-round limit applies. Missing checks, failed checks or missing worker evidence cannot pass; `--no-verify-gate` does not disable this gate.

- **`review`:** Inspect `/board show empty` and `/workspaces list`, review the retained diff and evidence, then use `/board accept empty` only when satisfied. Integrate changes manually. A later batch starts from committed `HEAD`, not the previous task's uncommitted checkout.
- **`blocked`:** Read the evidence and inspect any partial changes before `/board reopen empty`. A new run requires confirmation and starts from a fresh checkout.
- **Still `running` after interruption:** Verify all workers have stopped before `/board reconcile`. See [Recovery](#recovery). No automatic retry or cleanup is implied.

### Background missions

[Autopilot](src/flow/autopilot.ts) runs a **fixed selection** in waves using the same Night Shift sandbox, checks and retained checkouts. It is not a daemon. On an empty or archived board, `/autopilot on Normalize parser input` saves a guided brief without sending it to a model. [Save and approve the plan](#plan-and-track-a-change) before execution. With no goal, `/autopilot on` selects autonomous mode only.

Use a trusted idle TUI with a saved conversation, clean committed source, configured sandbox, selected model, `/harness auto`, native specialists, available budget and no unresolved effects. For example:

```text
/autopilot on
/autopilot workers 2
/autopilot duration 45m
/autopilot preview 4
/autopilot run 4
/mission
```

- **Scope:** Preview dispatches nothing. `run` asks once for the listed independent, ready `afk` tasks, not the entire board or newly eligible dependencies. Check IDs, areas, criteria, dependencies, source branch and commit, model settings, fallback consent and limits. Calls may cost money. Each task gets a fresh checkout of that commit for coding, verification, review, bounded fixes and project checks. Declared areas are scheduling hints, not write restrictions.
- **Limits:** `preview` and `run` take a task cap of 1–8 (default 8). `workers` sets wave size (1–8, default 1, subject to `/parallel`); `duration` sets the whole mission deadline (1 minute to 24 hours, default 30 minutes). The example allows at most two waves of two tasks. An unsuccessful or uncertain wave prevents the next one.
- **Control:** `/mission` or `/autopilot status` shows progress and board state. `/autopilot pause` lets the current wave finish while the clock keeps running; `/autopilot resume` releases the pause. `/autopilot stop` requests cancellation; `/autopilot off` also requests a return to direct mode. `/ghost` uses the same controller, including `/ghost start 4` for `run 4` and `/ghost cancel` for `stop`.
- **Afterward:** Session shutdown or branch navigation stops the mission. There is no automatic restart, acceptance or integration. Inspect `/board show <id>` and `/workspaces list`, including partial changes. Follow the [batch review and reconciliation steps](#run-and-review-a-batch) before authorizing more work.

### Docker constraints

The [Docker adapter](src/flow/docker-sandbox.ts) inspects and pins the local image ID per checkout. Fresh containers run Git integrity checks, project checks and the worker tools `bash`, `read`, `write`, `edit`, `ls`, `find`, `grep`. Unsupported tools fail closed.

| Boundary | Default |
| --- | --- |
| Network and mounts | `--pull=never`, `--network=none`, read-only root, only the writable checkout bound at `/workspace`. Ephemeral `/tmp` (256 MiB) also serves as `HOME`. |
| Privileges | Drop all capabilities, disable privilege escalation, use the host non-root UID/GID when available. No host home, API keys or Docker socket forwarded. |
| Resources | 2 CPUs, 2 GiB memory, 256 processes, 120 seconds and 512 KiB combined command output. File helpers default to 30 seconds and 2 MiB per file. |

**Network isolation applies to containers, not model requests.** Credentials, model calls, guardrails and accounting stay on the host. Files and tool results can reach the provider. Keep secrets out of commits and image layers, including image environment variables. The adapter cannot protect against an untrusted daemon or sandbox unrelated Lyra commands. Timeout, output overflow or cancellation may leave partial changes. Cleanup is best effort: check retained directories and any `lyra-nightshift-*` containers before retrying. Do not run unreviewed artifacts on the host.

## Configuration

The Pi agent directory defaults to `~/.pi/agent/`; change it with `--agent-dir` or `PI_CODING_AGENT_DIR`. Project paths below are relative to the working directory. Factory accounting uses `~/.lyra/` separately. Treat all three locations as potentially sensitive.

### Harness definitions

[Registry](src/registry.ts) precedence on reload, low to high: built-in → user (`<agentDir>/harnesses/*.json`) → trusted project (`.pi/harnesses/*.json`) → ephemeral session definition. A higher layer can shadow a native ID. Project loading defaults to **off**; the stock CLI does not set `projectTrusted`. An embedding host must explicitly trust the project via registry options or `setProjectTrusted(true)`. Saving with `/promote sql-auditor project` registers the definition now, but does not enable future project loading.

Example `<agentDir>/harnesses/sql-auditor.json`:

```json
{
  "id": "sql-auditor",
  "name": "SQL migration auditor",
  "description": "Review PostgreSQL migrations for locking and rewrite hazards.",
  "domains": ["postgres", "sql", "migrations"],
  "systemPrompt": "Inspect migrations. Cite affected tables and identify unsafe operations. Do not modify files.",
  "tools": { "kind": "preset", "preset": "readonly" },
  "tier": "fast",
  "maxTurns": 12,
  "permissionGate": { "kind": "readonly_only" },
  "inputFirewall": { "enabled": true, "mode": "flag" },
  "tokenBudget": { "maxTotalTokens": 100000 },
  "contextPolicy": { "maxToolResultChars": 10000, "cacheWarming": "off" }
}
```

IDs match `^[a-z][a-z0-9-]{0,63}$` except reserved IDs. `tools` is a preset (`coding`, `readonly`, `browser`, `none`) or an explicit list such as `{"kind":"allowlist","tools":["read","grep"]}`. A host can restrict user, project and runtime definitions via `allowedTools`. Consult the [schema and defaults](src/schema.ts) for `skills`, `model`, `thinkingLevel`, `tokenBudget`, `contextPolicy` and gate fields. Invalid files are skipped; inspect `registry.getDiagnostics()`.

**Hand-written files are validated, not filled with runtime defaults.** Set their gates and caps explicitly. `registerEphemeral` and `persist` apply `applyBestPracticeDefaults` to omitted fields. Definitions requesting `write`, `edit`, `bash` or `powershell` default to `block_destructive`, coding quality rules, 25 turns, 200k tokens and a 12,000-character result cap. Others default to `readonly_only`, 15 turns, 120k tokens and 10,000 characters. Nonempty tool sets default to a flagging firewall. Built-ins have their own policies.

### Security boundaries

[Guardrails](src/guardrails.ts) inspect tool names, arguments and text. They do not provide OS isolation. Restrict tool availability first, especially shell and third-party tools. Only execute trusted project checks.

- **Outgoing calls:** The parent applies `block_destructive` and the coding quality gate. Workers use their own policies. `readonly_only` rejects `write`, `edit`, `bash` and `powershell`; it does not classify arbitrary plugin tools. `ask_first` requires approval for its configured tools (those four by default) and denies when confirmation is unavailable. `allow_all` adds no permission restriction.
- **Destructive operations:** `block_destructive` screens shell patterns such as recursive forced deletion, hard Git resets, forced pushes and privilege escalation. Recognized npm, pnpm and Yarn installs need `--ignore-scripts`. File-tool writes are checked against workspace boundaries and protected paths such as `.env`, `.git/config` and selected SSH keys. Extend via `blockedCommandPatterns` and `blockedPathPatterns`. These checks do not constrain every effect of a shell command.
- **Quality:** `blockUnsolicitedMarkdown` restricts Markdown `write` targets to README, CHANGELOG, AGENTS, AGENTS.override, CLAUDE and `allowedMarkdownPatterns`. Coding checks also flag zero-delay timers, animation/idle callbacks, legacy Python idioms and nesting deeper than six. Optional `maxFunctionLines` and `forbiddenImports` add size and dependency rules. These are pattern checks, not a compiler.
- **Incoming text:** Parent and native worker hooks redact recognized secrets in tool results. An enabled worker `inputFirewall` checks for instruction overrides, direct agent addressing, exfiltration and other patterns, plus `extraPatterns`. `flag` adds a warning, `redact` replaces matching lines and `block` withholds the result text. `contextPolicy.maxToolResultChars` bounds displayed output. Not every worker enables a firewall. Logs, pages, issue text and model reports remain untrusted even without a warning.
- **Audit:** `.pi/audit.jsonl` is a best-effort [event log](src/audit.ts) for blocks, redactions, injection detections, provider switches, budget events and undo. It is neither a complete transcript nor proof that an action did not happen. Inspect paths and details before sharing or committing it.

### Project context and private memory

| Source | Contents and controls |
| --- | --- |
| [`.pi/feature-map.json`](src/feature-map.ts) | JSON array of `id`, `name`, `userPath`, `entryFiles`, `proofCriteria` and optional `verifyCommand`. `/features` shows the map. |
| [`.pi/decisions.json`](src/decisions.ts) | Object with a `decisions` array. Entries contain `id`, `title`, `decision`, `rationale`, `expectedPain` (`low`, `medium`, `high`), `recordedAt` and optional `files`. Use `/decisions`, `/learn <one-line convention>` or the `record_decision` tool. |
| [Private project memory](src/memory.ts) | Outside the checkout, keyed by working directory under `project-memory/` in the agent directory. Up to 32 confirmed notes of 240 characters each. |

Feature and decision data can enter the router prompt. Use `/memory add <fact>`, `/memory lesson <text>`, `/memory decision <text>` or `/memory reject <approach and reason>` for non-sensitive notes. `/memory search <topic>`, `/memory list`, `/memory review`, `/memory forget <id>` and `/memory clear` manage them. Changes require confirmation. Up to three topic matches can go to the model on ordinary turns. Private storage does not mean model exclusion; these are user reports, not permissions or verified evidence.

[Local intelligence](src/intelligence.ts) makes no model requests:

- `/brain` summarizes the JS/TS map, import hubs and declared features. `/brain parser` also looks up up to three matching private notes locally.
- `/context` shows estimated active context, remaining space, last prompt cache counts when available and advice on checkpoints or compaction. It performs neither action.
- `/forge skills` previews a checklist when at least two completed tasks on this branch share a category and sequence of 2–8 successful tool steps. Completion does not prove correctness. `/forge skills save` confirms a versioned, inactive Markdown file under `project-memory/` using generic steps, not commands or results. Review and copy manually to reuse.

### Models and thinking

Select the parent with `/model` or `--model provider/id`. A worker's explicit `model` takes precedence over its tier binding. API `modelTiers` entries precede `LYRA_MODEL_FAST`, `LYRA_MODEL_BALANCED` and `LYRA_MODEL_DEEP`. Use available model IDs, preferably `provider/id`. Project and ephemeral definitions cannot independently authorize a new destination. An unavailable or unapproved explicit binding can fail the run.

Without a binding, workers normally use the parent model. `fast` does **not** automatically select a cheaper model. See [adaptive selection](#worker-evidence-and-performance) and [request fallback](#model-fallback) for the exceptions. To keep unbound native workers on the selected model at medium effort:

```bash
export LYRA_DISABLE_FAST_FALLBACK=1
export LYRA_PIN_THINKING=medium
```

The first flag disables request fallback and adaptive model selection, not explicit model bindings. Setting all three tier environment variables to the same nonempty model also disables fallback. `LYRA_PIN_THINKING` overrides worker thinking preferences; `LYRA_FAST_THINKING` targets fast-tier or low-thinking workers when not pinned. Use levels supported by the chosen model. The [behavior spec](src/behavior-spec.ts) calls for raising unpinned reasoning one step on schema, API, security or persistent-data risks. A higher thinking level is not verification.

### Budgets and ledger

| Scope | Controls | Interpretation |
| --- | --- | --- |
| Session | `/budget`, `/budget 5`, `/budget tokens 50000`, `LYRA_MAX_COST_USD`, `LYRA_MAX_TOKENS` | Report or limit observed spend and tokens. `/budget tokens off` clears only tokens; `/budget off` clears both session limits. |
| Worker | `tokenBudget.maxTotalTokens`, `tokenBudget.maxCostUsd`, `maxTurns` | Native token accounting includes cache reads and writes. When remaining USD or tokens fall to twice the previous request's usage or less, the worker is asked for a final handoff. Lyra may reduce output or stop. |
| Headless factory admission | `/budget monthly`, `/budget monthly 100`, `/budget monthly off`, `--monthly-budget 100`, `LYRA_MONTHLY_BUDGET_USD`, `LYRA_MONTHLY_MAX_TOKENS` | A run is refused if recorded local-calendar-month spend or input + output tokens have already reached the cap. USD precedence: CLI, environment, saved value, otherwise uncapped. This is a start check, not a reservation. |

The [ledger](src/ledger.ts) appends factory records to `~/.lyra/factory-ledger.jsonl` (`LYRA_LEDGER_PATH`) including task text up to 500 characters, branch, optional issue, usage, cost, duration and outcome. Saved monthly USD settings use `~/.lyra/budget.json` (`LYRA_BUDGET_PATH`). Clearing the saved cap does not override CLI or environment settings. Unreadable or incomplete records can understate spend. Estimates and `$0` metadata are not billing guarantees; use token limits and provider-side controls where needed.

## OAuth accounts

Use `/login` for provider sign-in, `/logout` to disconnect and `/model` to select a model separately. API-key environment variables such as `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are alternatives where supported.

Open `/accounts` or choose **Sign in with an account** in `/login`. Choose **Add another account**, a provider and a unique 1–32 character name using letters, digits, `_` or `-`. Select an account to switch, rename, set priority, reauthenticate the same identity or remove it. `/accounts list` shows active accounts (`*`), ranks and cooldowns.

**The first login for a provider without a stored credential occupies Pi's shared `/login` slot. Removing it removes it from both Pi and Lyra.** Resolve invalid logins in the manager. A stored API key is not overwritten: keep it or explicitly remove it before switching authentication methods. Additional credentials are plaintext JSON under `<agentDir>/lyra-accounts/`, not in an OS vault. Protect the directory and backups. See [account storage](src/account-store.ts).

### Custom OAuth providers

Place an array in `<agentDir>/oauth-providers.json`, then restart Lyra and use `/login`. Example for an OpenAI-compatible service using OAuth 2.0 with Proof Key for Code Exchange (PKCE):

```json
[
  {
    "id": "my-provider",
    "name": "My Provider",
    "baseUrl": "https://api.example.com/v1",
    "authorizationUrl": "https://auth.example.com/oauth/authorize",
    "tokenUrl": "https://auth.example.com/oauth/token",
    "clientId": "your-client-id",
    "scopes": ["openid", "offline_access"],
    "models": [{ "id": "my-model", "name": "My Model" }]
  }
]
```

Register `http://127.0.0.1:1455/callback` with the provider unless overriding `redirectPort` or `callbackPath`. Port `0` selects an ephemeral port if the provider permits it. Use trusted HTTPS service endpoints. The [loader](src/oauth-provider.ts) defaults to `openai-completions`, text input, a 128,000-token context, 16,384 output tokens and zero cost metadata. Set model capabilities accurately; protect any configured `clientSecret`.

### Codex switching

Direct commands `/accounts add personal`, `/accounts switch personal`, `/accounts priority personal 1` and `/accounts remove personal` target Codex. Automatic switching is separate from model fallback and off by default.

**Enable `/accounts auto on` only if every eligible account is authorized to receive this project's conversation**, including the current valid shared Codex login. If that shared login changes outside Lyra, enable auto again to include its replacement as a fallback. `/accounts auto off` disables switching.

On a confirmed pre-output HTTP 429 with `usage_limit_reached`, the [Codex provider](src/codex-provider.ts) can send the same request and conversation to another ready account, lower rank first. The new account stays active. Limited accounts pause until reset, or one minute if no usable reset was reported. If none are ready, wait or change models.

### Usage and live quotas

`/usage` covers configured providers and providers used earlier on the active branch. `/usage <provider-id>` filters the report; `codex` maps to `openai-codex`, `gemini` to `google`. **Current session** sums assistant-message tokens on that branch by provider, not by login. Zero means no recorded tokens, not a full quota.

| Verified credential | On-demand lookup |
| --- | --- |
| Codex OAuth | `https://chatgpt.com/backend-api/wham/usage` for each valid, unexpired login, including shared, inactive and paused accounts. |
| Active Claude subscription OAuth | `https://api.anthropic.com/api/oauth/usage`. Both OAuth reports show five-hour and weekly remaining windows, with resets in Phnom Penh (UTC+7). |
| OpenRouter key, including its permanent OAuth key | `https://openrouter.ai/api/v1/key`: key spend, limit and remaining limit, not account credit. |
| DeepSeek API key | `https://api.deepseek.com/user/balance`: reported USD/CNY totals, granted and topped-up balances. |

OpenRouter and DeepSeek accept direct stored keys or their standard `OPENROUTER_API_KEY` / `DEEPSEEK_API_KEY` environment variables. [Usage lookup](src/usage.ts) excludes unverified sources, command keys, templates, runtime overrides and custom provider configurations. Requests use fixed HTTPS destinations, reject redirects and time out after ten seconds. Lookup failure does not hide local counts. `/usage` does not refresh, switch accounts or change cooldowns. Reauthenticate expired accounts in `/accounts`.

Gemini, OpenAI, Anthropic API keys and unsupported providers show local counts only. Pi's separate OpenAI ChatGPT login lacks the Codex account ID; Lyra does not forward that token for Codex quota or request admin credentials.

## Model fallback

`/health` or `/providers` reports passive observations, available rate-limit counters, cooldowns, exhausted quota and fallback order. `ok` is not a connectivity test. `/health reset` or `/providers reset` clears local health, not remote limits or account cooldowns. Unlike `/usage`, these commands make no probes.

Fallback is off by default. `/fallback` shows policy. Use physical models available in the session; listing them grants no permissions.

```text
/fallback order <provider>/<model-a>,<provider>/<model-b>
/fallback on
/health
```

- `/fallback paid on` permits potentially billable targets. **Every remote target requires consent**, even if listed as free. Only loopback endpoints with all rates zero and no pricing tiers qualify without it.
- `/fallback cross-provider on` permits a different provider **or base URL**. The destination receives the conversation, including any files and tool results, using its own authentication. A remote provider change requires both permissions.
- `/fallback cost` previews a price-based reorder for confirmation. Use `off` instead of `on` to revoke either permission, or `/fallback off` to disable fallback for the session.

For startup policy, set `models` (an array of `provider/id` strings), `enabled`, `allowPaid` and `allowCrossProvider` in `<agentDir>/failover.json`. Environment overrides: `LYRA_FALLBACK_MODELS` (comma-separated), `LYRA_FALLBACK_ENABLED`, `LYRA_FALLBACK_ALLOW_PAID`, `LYRA_FALLBACK_ALLOW_CROSS_PROVIDER`. Boolean overrides use `1` or `true` to enable.

[Request routing](src/routing.ts) allows **one replacement per request**, including when it skips a model already on cooldown. Eligible causes include quota exhaustion, rate limits and transient failures. There is no second replacement, persistent `/model` change or replay of a tool sequence. No switch after output, on tool continuations, cancellation, authentication errors, policy refusals or context overflow. Explicit worker model and tier bindings stay pinned.

[Target selection](src/failover.ts) respects session model scope, endpoint consent, capabilities, thinking level, context and remaining budget. Lyra counts reported failed usage and estimates input plus the output allowance. A finite USD cap can exclude unpriced remote models even with paid consent.

## Recovery

An interrupted tool may have succeeded. For example, the remote branch may exist even if the shell never returned a result. Lyra blocks further potentially side-effecting tool calls on a branch with unresolved effects. Do not rerun the command to find out what happened.

You can still inspect the workspace with a fresh, single built-in `research` call. Use only `harnessId` and `task`, without a session key, alternate directory, batch or chain. Lyra checks the actual specialist and tools, not the task description. This does not clear earlier effects or replay work. Shell-capable workers such as `verify` still require review.

1. Reopen the **same saved session branch** in the trusted project's TUI. Run `/recovery inspect` (aliases `/recovery`, `/recovery status`, `/recovery review`). Inspect running and unresolved IDs, timestamps, requested specialist labels where available, recent outcomes and the last eight tool milestones. A requested role is not evidence that it ran. `responded` means the model stopped normally, not that checks passed.
2. Compare the transcript with actual files, Git state, retained checkouts and external effects. The [effect journal](src/recovery.ts) records opaque IDs, tool labels and states, not arguments or results. If the journal is damaged, verify state manually before starting a new session.
3. Once idle, use `/recovery smart` or `/recovery ack` to select and confirm **one inspected effect**. Repeat for each verified call. `/recovery ack <id>` records that specific acknowledgement directly, without a picker. Acknowledgement records your review. It does not replay, undo or certify success. For orphaned Night Shift work, [reconcile the board](#run-and-review-a-batch) separately.
4. Confirm `/recovery resume` (alias `/recovery continue`) for a new, potentially billable follow-up asking the agent to check state first. It requires an idle session, available budget, resolved effects and current task evidence in context. Restate the task if evidence is stale or missing. `/recovery discard` hides progress on this branch after confirmation without erasing history, resolving calls or undoing work.

### File changes and checkpoints

| Command | What it can recover |
| --- | --- |
| `/changes` | Review eligible `write`/`edit` snapshots from the last completed run. Keep without staging, or discard a verified change to an existing file with confirmation. New files are keep-only. Discard keeps a local backup and clears older undo checkpoints. Shell changes, stale snapshots and skipped files need manual review. |
| `/timeline` | While idle, choose from up to eight recent runs with captured edits in session memory. Uses the same file review, freshness checks and discard rules as `/changes`, not a full history or whole-run rollback. |
| `/undo` | Restore the latest available in-memory [Git checkpoint](src/checkpoint.ts) taken before a potentially mutating delegation. This can overwrite tracked changes, affect the index and **delete newly created untracked files**. It does not back up the contents of existing untracked files or reverse external effects. Inspect unrelated work first. |
| `/checkpoint save baseline Parser tests pass` | Save a private named pointer to committed `HEAD`, **not** staged, unstaged or untracked changes. Up to 32 per project. Use `/checkpoint list`, `/checkpoint show baseline` or `/checkpoint forget baseline`. |
| `/checkpoint recover baseline` | If the commit is still available locally, confirm a separate temporary checkout. The current tree is untouched. Review and clean up manually. |

[`/pr draft`](src/operations.ts) displays a local summary of Git status (up to 40 paths), risks and up to eight recent recognized session test command outcomes. These are shell results, possibly stale or unrelated to the final diff. It does not run tests, stage, commit, push or open a PR. Contrast [factory issue publication](#headless-factory-and-session-caps).

### Session alerts

[`/watch checks`](src/subscriptions.ts) enables test alerts only. `/watch ci` also listens for local CI events. `/watch status` and `/watch review` show state and manual guidance. `/watch stop` clears shared alerts, history and reminders, including those set with `/subscribe`. No polling, reruns or automatic repairs.

`/subscribe checks` enables both sources. It watches failed `bash` and `powershell` tool results starting with recognized test commands. It does not watch other terminals or poll CI. With checks enabled, use `/subscribe report` to report a CI failure or emit `pi.events.emit("lyra:ci", { status: "failed", id: runId })` from a local extension. Use a nonblank string ID up to 256 characters. Lyra remembers 64 recent IDs and limits notifications to one per source per 30 seconds.

`/subscribe status` shows counts, source and reminder. `/subscribe review` offers manual guidance, not a rerun or model request. `/subscribe remind 15m` sets or replaces an independent one-shot timer (1–1440 minutes). `/subscribe cancel` or session end clears alerts and history.

## Worker evidence and performance

**`RETURNED` counts responses, not successful tasks.** Expand `invoke_harness` for each result. `VERIFY EXIT UNKNOWN` means missing explicit exit evidence. Even a reported zero shows `VERIFICATION UNCONFIRMED`: a worker report is not a project gate. A stopped worker's observed tool counts, errors and unfinished calls are separate from its partial text. Inspect changes before continuing.

### Context and cache behavior

- The expanded profile includes peak single-prompt tokens including cached input, successful reads, repeated reads and total/peak result text lengths. Lengths are UTF-16 units, not tokens, and exclude images. A repeat has the same path, offset and limit in one attempt, not necessarily the same contents. Retry and fallback attempts reset read history; totals add and peaks retain the maximum. The numeric profile does not suppress reads.
- With compaction enabled, [read reuse](src/read-context.ts) can shorten identical text **only in outgoing prompts**. Each read still runs. The earlier full result must remain visible in consecutive read-only batches. Normal thresholds: second copy at 1,024+ characters, third at 512–1,023. Under context or budget pressure: second copy at 256+. Changed text, another tool, a new user message, incomplete batches, errors, truncation and firewall notices break reuse. Original results and profile counts remain intact.
- Finite worker budgets prevent model-generated compaction summaries and worker cache warming, not local read reuse. The runner also cancels overflow-retry compaction. [Pi cache warming](../coding-agent/docs/settings.md) requires a declared model cache lifetime and at least $0.05 estimated avoided miss cost. `streaming` warms during runs, `idle` also covers up to 30 minutes between runs, and `off` disables warming, not provider caching. Refresh usage counts. A shared prompt prefix is not proof of a cache hit.

### Performance and adaptive selection

`/performance` summarizes the last 128 worker runs: outcomes, mean and P50/P90 latency, token and cache usage, cost, peak prompts and repeated reads. Retries, request failovers and mixed-model runs count toward totals but not per-model selection evidence. Session balances and current router context are separate from the rolling window. The latest 10-task virtual benchmark, if present, is a saved project result, not a grade for this session.

`/performance adaptive on` enables session-only adaptation; default and reset state is off. `/performance adaptive off` restores normal selection. [Adaptive policy](src/performance.ts) uses the last ten runs for advice. For a single clear lookup it can narrow project context while retaining high-pain decisions and `/learn` rules. Ambiguous, risky, pinned and factory requests retain normal context. It filters coding reminders by topic; switching it off does not disable ordinary reminders.

For routine unbound fast-tier tasks, selection can use compatible fast models from the enabled fallback order on the same provider and endpoint. Both need at least five timed completions for that harness. The alternative needs no observed failures, more than 20% lower mean latency and no worse P90, average cost, peak prompt or repeated reads. Tiered pricing, model scope, warm-session keys and finite session or worker budgets prevent this optimization. In particular, native presets have finite token caps. Request fallback is a separate decision.

## Evaluation

Choose the measurement that answers your question. A harness policy test, a generated function, a virtual agent replay and an installed CLI run different code and have different cost boundaries.

| Command | What runs | Writes history? |
| --- | --- | --- |
| `/evaluate` | Offline permission, installation, firewall, Markdown, token-boundary and handoff checks. No model or project scripts. | Yes |
| `/evaluate coding` | One confirmed, potentially billable request with five fixed challenges. No tools, project context or conversation. | Yes |
| `/insights [coding]`, `/improve [coding]`, `/lessons [coding]` | Read failure frequencies, rank current fixes or show consecutive misses. No edits or requests. | No |
| `/improve verify` | Compare the currently loaded harness with the latest saved offline baseline. | No |
| `/improve verify coding` | Preview eligible reminders, then confirm a paid trial against the latest unguided result for that suite, provider and model. | No |

The [evaluation store](src/evaluation-store.ts) keeps the latest 30 runs across both suites in `.pi/evaluations.json`: suite, timestamp, failed check IDs and, for coding, provider and model. It does not store generated code or tests. Ignore this file and `.pi/evaluations.json.lock` in Git if results should remain local. Comparisons use matching suites and, for coding, matching provider and model. `coding-v2` does not compare against `coding-v1`.

### Coding tasks and failure memory

The [coding suite](src/coding-evaluation.ts) scores 34 checks across interval union and regression tests, transaction retries and ID zero, shipping-fee refactoring, checkout dependency direction and cycles, and cache-expiry tests against four faulty implementations. Missing sections lose their own checks. Submitted JavaScript functions run in separate [QuickJS workers](src/coding-sandbox.ts) with no tools, 1.5 seconds and 16 MiB each. Graphs and test cases are graded independently. The request allows 4,096 output tokens. Lyra checks estimated USD cost when capped; actual charges can differ. This is not an overall skill rating.

`/lessons` and `/lessons coding` report checks missed on at least two consecutive comparable runs. A pass clears the streak. Up to three built-in coding reminders, one per affected task, may enter ordinary prompts. A whole-task miss could be an omitted answer, so it cannot trigger a reminder. No saved free text is injected and standard evaluations remain unguided.

To verify a fix, save a baseline with `/evaluate`, inspect `/improve`, change and reload Lyra, then run `/improve verify` **before** saving a new result. For recurring coding misses, `/improve verify coding` sends the same tasks with reminders as separate system instructions. Both trials flag recoveries, remaining misses and regressions; a higher total does not excuse new failures. Neither clears lessons or proves causation. Save a fresh standard baseline separately.

`/performance` also counts opportunities and firings for eight optional prompts: routing advice, failure and context nudges and five coding reminders. [Reminder review](src/interventions.ts) tracks up to eight recent models and eight matching graded runs per model at last use. Two consecutive partial misses of the same check followed by three clean task grades prompt manual review. Whole-task misses break streaks. Nothing retires automatically; permission and safety checks are not candidates.

## Benchmarks

Choose the provider, model and thinking level first. Both comparison modes require interactive confirmation and can incur charges. `/benchmark cancel` stops further work, not charges already incurred. The expanded suite adds 40 scenarios to the same ten tasks.

| Participants | 10 tasks | 50 tasks | Trials |
| --- | --- | --- | --- |
| Virtual Pi-style baseline and restricted Lyra | `/benchmark compare` | `/benchmark compare 50` | 20 / 100 |
| Installed Pi and Lyra | `/benchmark installed` | `/benchmark installed 50` | 20 / 100 |
| Installed Pi, Lyra and Claude Code | `/benchmark installed claude` | `/benchmark installed 50 claude` | 30 / 150 |

### Virtual replay

The [replay](src/benchmark/runner.ts) tests a controlled baseline against Lyra's router prompt, guardrails and built-in specialists, not installed products. The provider receives fixed tasks and virtual tool results, not the current project or transcript. Each side gets 12 requests, 50,000 tokens and 120 seconds per task including delegates: up to 240 or 1,200 requests overall. Usage counts toward `/budget`. Limits are checked before requests; the final response can overshoot.

`/benchmark`, `/benchmark report` and `/benchmark history` read results offline. Append `50` to `report` or `history` for the expanded suite. `.pi/benchmarks.json` and `.pi/benchmarks-50.json` each retain up to 30 complete runs with outcomes, regressions, usage, cost and timing, not prompts, files or transcripts. Costs per pass include unsuccessful trials. Suggestions do not apply changes.

### Installed CLIs

**Set external spending limits before running.** [Installed comparisons](src/benchmark/installed.ts) reject finite session USD or token budgets because CLI usage and charges are unknown and excluded from Lyra accounting. Virtual replay request and token limits do not apply. Reports, including partial results, are displayed but not saved to replay history.

| Requirement | Operator responsibility |
| --- | --- |
| Runtime | Trusted `docker` on `PATH`, local Linux daemon on the default socket, empty Docker config. The driver does not use your configured context or proxy settings. |
| `LYRA_BENCH_IMAGE` | A local immutable image ID (`sha256:` plus 64 lowercase hex digits), not a tag. No pulls. Include `node`, `pi`, `lyra` on `PATH`, no credentials or `VOLUME` declarations. Configure provider routing outside `HOME`. |
| `LYRA_BENCH_NETWORK` | A dedicated named **internal** Docker network exposing only a trusted proxy that accepts credential-free requests and enforces spending limits. Docker's internal flag alone does not isolate peers or host services. Lyra checks the flag, not proxy isolation or billing controls. |

Each [trial container](src/benchmark/container.ts) runs as `10001:10001` with one CPU, 1 GiB memory, a read-only root and fresh non-executable temporary mounts at `/workspace`, `/tmp` and `/home/trial` (`HOME`). No host credentials are passed. The CLI gets 115 seconds inside a 120-second trial deadline.

For the third participant, install Claude Code and a trusted executable **inside the image** at `/usr/local/bin/lyra-bench-claude`. It runs without arguments in `/workspace` and reads one JSON object through EOF on stdin: `{"provider":"…","model":"…","thinking":"…","prompt":"…"}`. It must run Claude Code noninteractively with those exact settings and proxy limits, edit fixtures in place and return zero only on normal completion. Refuse unsupported settings rather than substitute a model. Lyra cannot verify adapter behavior.

Only original fixture files are graded, not stdout or stderr. A nonzero CLI or adapter exit stops comparison without scoring that trial; it may indicate missing configuration. Signal crashes and CLI timeouts count as failed trials only after container removal is confirmed. Infrastructure errors, trial deadline or uncertain cleanup stop the run. Reports include passes, regressions, container time excluding grading and sampled Docker memory when available, not peak process RSS.

## Maintainer commands

From a prepared source checkout, build the package and run focused tests from its directory. See the [root README](../../README.md) for workspace setup. For code changes, run `npm run check` from the repository root.

```bash
npm --prefix packages/super-harness run build
cd packages/super-harness
node ../../node_modules/vitest/dist/cli.js --run test/statechart.test.ts test/factory-headless.test.ts
node ../../node_modules/vitest/dist/cli.js --run test/flow-board.test.ts test/flow-nightshift.test.ts test/flow-docker-sandbox.test.ts
```

### Offline extension benchmark

From the repository root with workspace dependencies installed:

```bash
node packages/super-harness/scripts/benchmark-extension.ts
node packages/super-harness/scripts/benchmark-extension.ts --write-baseline /tmp/lyra-baseline.json
# After the change, on the same machine and Node version:
node packages/super-harness/scripts/benchmark-extension.ts --check /tmp/lyra-baseline.json
```

The [benchmark driver](scripts/benchmark-extension.ts) uses a temporary eight-feature project and in-process faux provider. Five fresh processes measure startup, CPU, memory, one simulated delegation and default versus adaptive prompt construction (20 warmups and 200 timed lookups per mode). Compare medians. Baseline writing requires a new file; checking requires a matching environment and fails on configured regressions. `prefixBytes` measures common leading bytes across two lookups. `EstTokens` rounds bytes divided by four up; neither is a tokenizer count, bill or cache-hit measurement.

### Source updates

For source installations, `lyra update` fast-forwards the Lyra checkout, **discarding local `package-lock.json` drift**. Other edits can block the pull. `lyra update --full` also forces dependency installation and model data hydration. `LYRA_HOME` can select a source checkout; `LYRA_NO_UPDATE_CHECK=1` disables the interactive GitHub release check. See [update behavior](src/update.ts).
