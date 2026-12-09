# Changelog

## 0.5.0 (unreleased)

- An OpenCode task that hits the executor timeout now interrupts its service session (and records `task.provider_abort`), as cancel already did. Before, only the `opencode run` client was killed and the session kept running in `opencode serve`: a worker's `cargo test` ran on for over an hour after its task was marked timed out.
- A failed task whose provider or model could not run (quota, usage limit, rate limit, outage) is now marked `unavailable: true` and surfaced in MCP `task_status` and the `tasks ID` view, so the parent can redispatch to another role or do the work itself. OpenCode's model chain also treats a usage-limit error as an availability failure and switches models.
- An OpenCode provider abort (cancel, interrupt and timeout) now allows 30 s instead of 5 s for the `opencode api` call: a cold call can take ~20 s under load and used to fail with `spawnSync opencode ETIMEDOUT`, leaving the service session running.
- A task dispatched without `--approve-all` (MCP `approveAll`) now says so: the receipt carries `write: false` and a notice that the worker can only inspect files. Before, an OpenCode writer silently ran on the read-only `plan` agent and "completed" with only a plan.
- `follow-up` now keeps the previous task's write permission unless `--approve-all` / `--no-approve-all` is given. Before, a fix-up round on a writer task silently ran read-only and could not edit anything.
- A writable OpenCode follow-up of a read-only turn now passes `--agent build`; a resumed session otherwise kept the `plan` agent and its edit tools stayed blocked despite `--auto`.
- Retry an OpenCode run, up to twice, when it fails before any step with "exited before reporting readiness", the server-startup race seen when several workers start at once.
- Add an ordered `models` list to a role (OpenCode only): a task starts on the first model and is retried on the next only when the current one cannot run (availability failure before any step or file change), with a `task.model_fallback` event per switch and every failed model named in the final error.
- MCP tools now follow the conversation's current session after an interactive resume: hooks record the live session under the host PID and the server reads it on every call, instead of keeping the ID it saw when it was spawned.
- MCP host instructions, the `delegate_task` `task` description and the delegate skill now say to pass the whole brief inline in `task`, not as a brief file the worker must read; a file left only a pointer in the task record and handoffs. `--prompt-file` stays for the shell CLI.
- Fix finished delegation workers lingering in the Claude Code band: job writes now stamp a fresh `updatedAt`, and the band rebuilds a re-read job instead of trusting the old `updatedAt` as a change marker, so a completed task shows `done` and drops out after 60 seconds.
- Fetch OpenCode per-model reasoning efforts from `opencode api model.list` (each model's variant ids, exactly the values accepted after `#`), instead of showing "no effort" for every model; a failed or slow variants call keeps the model ids with empty efforts and a hint.
- Worker task phases now advance from `starting` to `running` on the first progress event and to `checking` while acceptance checks run, and `tasks ID --brief` no longer repeats the provider prefix in `Executor/model`.
- Acceptance checks now record `failures` on failed checks (up to 20 de-duplicated node:test/pytest/error marker lines from the whole output, 300 chars each), shown in `tasks ID` and compact MCP views; new `tasks ID --brief [--json]` and compact `task_status` return the worker's final report instead of its full narration.
- Fix the event-log lock on Windows: EPERM, EACCES and EBUSY while opening or unlinking the lock file are now retried as contention instead of aborting a concurrent task event.
- Fix cancellation of OpenCode tasks: cancelling now aborts the session inside OpenCode's background service (`opencode api session.interrupt`), records `task.provider_abort` with the outcome, and no longer leaves the session editing files after the local client is killed.
- Add runner-enforced acceptance checks: `delegate --check "CMD"` (repeatable) and MCP `checks` make the runner execute each command after a completed worker, record `checkResults` and fail the task on any nonzero exit or timeout; follow-ups inherit the checks.
- The `delegate` skill and README recommend two layers: the orchestrator plans, judges and integrates, executors write all code (including check scripts), and a reviewer, ideally on a different model family, checks only risky diffs. Same-model planner, auditor and advisor roles are no longer suggested by default.
- MCP `task_status` and `task_wait` return a compact task: no echoed brief (it appeared twice), routing internals or duplicate changed-file paths, which cut a typical finished-task read from about 3K tokens to a few hundred. `task_status` with `full: true` returns the whole record.
- `wait ID ID... --wake` waits on a batch of parallel tasks with one background command: it returns when all have results, or as soon as any fails, needs input or loses its worker (`--any` returns on the first). Entries are compact status lines, so the parent spends one wake-up per batch instead of one per task.
- Start Claude CLI workers lean by default (`--strict-mcp-config --setting-sources project,local --exclude-dynamic-system-prompt-sections`). They no longer inherit the host's MCP servers, user plugins or user-level instructions, but keep the project's own instructions. A trivial task's context dropped from about 126K to 10K tokens. The executor/role option `startup: "full"` (also `models set --startup`) restores the inherited setup.
- Add `/models`, a full-width form above the prompt (a hooks module, no model turn) listing every role at once. Enter on a role opens its editor, with one model list across all providers (each entry shows its provider and supported thinking efforts, filterable by model or provider name), then the efforts that model supports and a fallback. Edits stay a draft until Save, which runs the runner's validated `models set/unset` once per changed role and keeps the form open, naming the role, if one fails. The question-driven flow moved to `/agent-delegation:models-ask`. `models set --clear-fallback` removes a fallback.
- Add the `models` runner command: refresh every installed provider's catalog in parallel and assign any model (listed or not; unlisted IDs are saved with a warning) to any role in a per-user `config.json` in the data directory, used when a project has no `.agent-delegation.json`. Changes are validated and written atomically.
- Add an optional role `fallback`, recorded on the task and reported after failure, never switched to automatically.
- Point tests at a throwaway data directory so they never read or write the developer's task state or configuration.
- Name the offending flag in unsupported-option errors (they said `--unknown`), and answer `--help`, `-h` and a bare invocation with usage instead of an error.
- List the OpenCode model catalog in `providers --probe` (`opencode models`), accept `--model` there so a single route can be checked, and report why a probe failed (stderr, exit code or timeout) instead of a bare "failed".
- Stop sending an automatic context snapshot's objective when it repeats the assignment verbatim, which doubled every delegated prompt.
- Record `write: true` on a delegated task only when `--approve-all` actually granted writes, and print a message from `doctor` when no tasks are visible.
- Fall back to an existing local `main` or `master` in `detectDefaultBranch` when there is no remote or `init.defaultBranch`.
- Add an OpenCode executor (`opencode run --format json`) with session follow-ups, read-only roles on its `plan` agent, step usage and edited-file reporting, and make it the starter and fallback default executor. It cannot fill schema-constrained supervisor roles.
- Add `advisorRole` for any worker: a configured advisor answers the worker's `consult_advisor` MCP tool calls mid-turn and reviews every finished, failed or blocked turn, resuming the worker's session with REVISE guidance within `advisorRounds` and reporting escalations to the parent in `result.advisor`.
- Fix OpenCode workers running in the parent's directory: OpenCode takes its project from `PWD`, which a spawned process inherits unchanged.
- Add an `advisor` option for Claude CLI roles and executors that passes `--advisor <model>` to the worker, report `advisorCalls` in its result, and add a notice when the worker's session disables the feature-flag fetching the advisor needs.
- Require explicit `--approve-all` before a supervisor run executes project-configured `verifyCommands`, and add a security and trust-boundary document covering executable configuration, prompt injection, local state and provider policy.
- Default task state to a per-user data directory instead of the system temporary directory, centralize its resolution, and migrate state left by older releases on first use.
- Split task publication into named steps, and return independent executor views instead of mutating registry singletons.
- Add recorded Codex, Claude and OpenCode event fixtures with replay and end-to-end smoke tests, and document the provider capability matrix, event contracts and fixture-refresh procedure.
- Restructure the README around a quick start, and move detailed configuration and supervisor guidance into dedicated documentation.
- Make agy opt-in and report a `policy` warning for it in `providers`: Google does not support orchestrating agy from third-party coding agents under consumer logins.
- Fix the shared lock so concurrent writers stop colliding and a lock left behind by a killed process no longer wedges a task ID forever. The wait now uses a jittered backoff with a larger budget, and an abandoned lock is broken only once its recorded holder is confirmed gone and the file identity still matches, so a live holder is never locked out of its critical section.
- Give the MCP delegation test enough headroom to assert that a zero-timeout wait returns without blocking while the worker is still running.

- Add a stdio MCP server to the Claude Code plugin (`.mcp.json`, `scripts/mcp-server.mjs`) exposing delegate, follow-up, status, wait, steer, interrupt, cancel and capabilities tools over the existing runner. Delegation results carry a `wakeCommand` built on the new `wait --wake`, which blocks until a result, required input or lost worker so a background host command can re-invoke an idle parent.
- Give ACP readiness probes a 60-second default; the official Antigravity ACP server 1.4.1 takes about 30 seconds to answer `initialize` on Windows.
- Scope runner tasks to `CLAUDE_CODE_SESSION_ID` when no explicit session is set, and export `AGENT_DELEGATION_DATA` from the SessionStart hook so Bash runner commands use the same state root as the hooks and MCP server.

- Add parent-scoped `doctor` diagnostics and explicit interrupted-task repair after confirmed process exit. Preserve context, native sessions and retry identity; keep supervisor checkpoints resumable and never automatically rerun writes.
- Add `providers` readiness reports and opt-in bounded Codex App Server/Claude Agent SDK model discovery plus ACP initialization. Separate catalog presence from model access and discover managed ACP runtimes consistently during preflight.
- Add an ordinary-prompt evaluation launcher for installed Codex/Claude hosts with isolated projects, transcript capture and acceptance/delegation evidence grading. Live behavioral evaluation remains blocked by the Windows shell launcher.

- Add Windows Antigravity ACP runtime discovery and an explicit `acp-setup --check|--install` command using the official registry and paired server/helper archive, with managed adapter discovery and installer tests. The focused 30-test suite passes, including Windows extraction and isolated plugin packaging; actual Google runtime installation remains blocked by the current shell sandbox.

- Refine the plugin into a terminal-first orchestration workflow: asynchronous `delegate`, parent-scoped `tasks`, bounded `wait` and cursor-based `watch`, and tracked `follow-up` with native session reuse or portable provider handoffs.
- Make dispatch retry keys idempotent across concurrent calls, retain their terminal results, serialize follow-up turns, preserve prepared context in queued tasks, and expose owned supervisor children to parent views, controls and completion hooks.

- Add opt-in Codex App Server, Claude Agent SDK and Antigravity ACP adapters with provider-owned native sessions, scoped permissions, capability checks and supported active-task controls. Keep CLI defaults.
- Add immutable context revisions with hashes and stale-update checks, shared supervisor snapshots, durable ordered events, bounded parent-scoped completion hooks and task coordination commands.
- Add optional read-only monitor advice after failed supervisor evidence gates; preserve acceptance criteria and bounded retries without model polling.

- Add explicit supervisor `run` mode with durable checkpoints, planner/worker/reviewer stages, isolated Git worktrees, patch integration, configurable verification evidence gates, bounded revisions, resume, and identity-aware cancellation.
- Complete omp-style supervisor fan-out: validated multi-step plans with unique IDs and non-overlapping file ownership, typed worker results, bounded concurrent worktrees, per-task checks and structured review, ordered multi-patch integration, durable per-task resume, and fan-out cancellation.
- Add automatic orchestration instructions, shared planner/advisor/executor/reviewer/explorer/tester contracts, and native-or-CLI role routing.
- Add project `configure`, inspectable `route`, and interactive `start` commands. Generate Codex and Claude native agents while preserving existing project instructions and edited agents.
- Apply read-only role intent to all CLI adapters and separate configured parent model selection from worker models.
- Retry transient Windows sharing-lock failures when atomically updating concurrent job records.
- Add the `agent-delegation` plugin for Codex and Claude Code, with one shared delegation skill and configurable executor roles.
- Add a host-neutral runner and Codex/Claude CLI adapters alongside agy. Preserve the existing agy commands and installer.
- Scope resume to executor and parent session; support prompt files, normalized structured results, explicit permissions, timeouts, and child-process cancellation.
- Discover jobs from individual records to avoid concurrent index updates losing jobs. Retain active jobs when pruning terminal history.
- Correct the legacy stop-gate loop guard and skip hooks in delegated workers.
- Add adapter, packaging, concurrent-worker, cancellation, opt-in live CLI, and isolated installer tests.
- MCP `delegate_task` and `task_follow_up` now accept `timeoutMs` to raise the executor time limit above the 30-minute default (every MCP task used to be capped there, killing long builds and test suites mid-run), and the `follow-up` CLI help now shows `--timeout-ms`.

## 0.4.1 (2026-09-09)

- Renamed marketplace and package manifests from `gemini-plugin-cc` to
  `agy-plugin-cc`.
- Fix (broker lifecycle): `spawnBrokerProcess` now invokes `process.execPath`
  directly instead of relying on `node` in PATH. Added `reapStaleBroker` to kill
  hung or orphaned broker processes (`taskkill` on Windows, `SIGTERM` on POSIX)
  before spawning replacements.
- Fix (context transfer): `extractClaudeContext` now parses real Claude Code
  transcript JSONL structures (`message.content`), strips non-transferable tool
  result blocks, and introduces `selectContextTurns` to ensure user instructions
  are not crowded out by assistant narration.
- Commands: Modernized `/agy:cancel`, `/agy:result`, `/agy:status`, and
  `/agy:transfer` to Claude Code's direct execution `!`node ...`` shorthand.
- Cleaned up unused imports and aligned documentation with on-demand preview.

## 0.4.0 (2026-08-26)

- Fix: the broker now runs one agy child per request instead of a single
  flight. Concurrent `Agent(subagent_type: "agy:task")` fan-out no longer
  collides into `-32001 Broker busy` failures, notifications are routed per
  request, and a disconnecting client kills only its own runs.
- Broker accepts `--binary` / honors `AGY_BINARY` (node scripts wrapped with
  the running Node executable), mirroring the executor — enables fully offline
  testing against the `fake-agy` fixture.
- Fix: `agy-task` / `agy-plan-phase` subagents no longer hardcode
  `--approve-all`. Approval follows the standard resolution chain (explicit
  flag > session mode > plugin config > settings > off); fan-out auto-approval
  is now an explicit orchestrator choice instead of an accident of routing.
- Tests: offline broker suite (`tests/broker.test.mjs`) covering concurrent
  fan-out (asserts overlapping execution windows), stream-json notification
  forwarding, failure propagation, and unknown-method errors. Ported the root
  ad-hoc smoke scripts into real suites — `tests/phased-plan.test.mjs`
  (synthesis gates, abort, failed-phase handling) and
  `tests/context-transfer.test.mjs` (turn extraction, prompt building,
  transcript path resolution) — so `npm test` no longer picks up manual
  scripts that need a live broker.
- Docs/agents: repositioned agy as an executor, not a diagnostician.
  `agy-rescue` now routes fully-specified tasks and plan steps for execution
  instead of inviting "stuck / debugging rescue" delegations, returns failure
  output verbatim (with permission hints) instead of empty hands so an
  autonomously fanning-out orchestrator can react, quotes its task argument
  against shell word-splitting, and never self-grants `--approve-all`.
- Fix: `/agy:transfer` shipped as docs-only with no executable step. It now
  runs `scripts/transfer-preview.mjs`: resolves the transcript
  (`AGY_TRANSCRIPT_PATH` or `--source`), extracts recent turns, and prints
  the context prompt preview verbatim. `validate-commands` now accepts
  Agent-tool delegation (`subagent_type`) and any plugin-script invocation
  instead of demanding a literal companion call in every command file.

## 0.3.1 (2026-08-22)

- Fix: permission denials now surface an actionable hint. A failed task whose
  error matches agy's denial wording (`permission check failed`, `soft-denying
  tool confirmation`) prints `hint: ... --approve-all` on stderr; a soft-denied
  "success" (exit 0, empty output) gets the same hint. Runs already launched
  with `--approve-all` are pointed at `--add-dir`/admin policy instead.
- Fix: failure lines report the real agy envelope status (e.g.
  `agy task failed (ERROR): ...`) instead of the misleading wrapper status
  (`agy task failed (completed): ...`).
- Fix: prompting docs no longer claim read-only shell commands are auto-allowed
  in headless mode. Verified against agy 1.1.17: *every* shell command requires
  approval; only built-in file reads/edits inside trusted workspaces bypass the
  gate. Delegated prompts now instruct agy to use file tools instead of shell
  discovery commands.
- Investigated finer-grained alternatives to `--dangerously-skip-permissions`
  on agy 1.1.17 and found them unusable headless on Windows: PreToolUse allow
  hooks fire after the permission gate, `toolPermission=always-proceed` hangs
  print mode, and `proceed-in-sandbox` fails ("context canceled").
  `--approve-all` remains the only working path for shell-capable tasks.
- Fix: `/agy:result` now renders task/plan results for review — verbatim
  response, changed files, phases, conversation id, and error/notice sections —
  instead of dumping the raw executor envelope (usage counters included).
- Universal installer: `node scripts/dev/install.mjs` registers the directory
  marketplace, installs and enables the plugin using names read from
  `.claude-plugin/*.json` (rename-proof), tolerates re-runs, and works on a
  stock Claude Code setup. `--check` is a doctor that reports marketplace
  registration, installed version vs manifest, enablement, and `agy` CLI
  availability without changing anything.
- Approval no longer needs to be typed every time. `task`/`plan` now resolve
  `approveAll` in order: explicit flag > live Claude session mode (the
  SessionStart hook exports `AGY_APPROVE_ALL=1` when the session runs in
  bypassPermissions) > plugin config (`setup --enable-approve-all`, persisted
  per workspace) > Claude settings (`permissions.defaultMode:
  bypassPermissions`, honoring `CLAUDE_CONFIG_DIR`) > off. New
  `--no-approve-all` flag force-denies regardless of inheritance; `/agy:task`
  asks once via AskUserQuestion when nothing decides. `acceptEdits`
  deliberately does not inherit — it only auto-accepts file edits, not shell
  commands.
- Fix: background job launches no longer block the parent process (the
  detached worker's stdio pipes kept the parent alive until the job finished).
- Fix: hook scripts no longer hang on real sessions where stdin never closes
  (TTY); they now time out and force-exit well under the 5s hook budget.
- Fix: the stop-review gate reads Claude Code's `last_assistant_message`
  payload field directly (transcript parsing kept as fallback).
- Verified end-to-end against a real Claude Code session: plugin validation,
  all slash commands, the rescue subagent, and the Stop/SessionEnd hooks.
- Verified cancellation kills the full agy process tree on Windows.

## 0.3.0 (2026-08-07) — Antigravity (agy) rewrite

- **Migrated from the retired `gemini` CLI to the Antigravity CLI (`agy`).**
  The Google `gemini` CLI was retired on 2026-06-18. `agy` is its successor.
- Replaced the planned ACP broker architecture (no `--acp` transport exists on
  `agy`) with a stateless-per-run executor model: one `agy` headless child per
  job, conversation resume via `--conversation <id>`, structured output via
  `--json-schema`.
- Added a multi-executor core (executor registry) so additional agent CLIs
  (e.g. codex) can be added behind the same job store and command surface.
- New command surface: `/agy:setup`, `/agy:task`, `/agy:execute-plan`,
  `/agy:rescue`, `/agy:review`, `/agy:adversarial-review`, `/agy:status`,
  `/agy:result`, `/agy:cancel`.
- Background jobs with status/result/cancel, session-lifecycle hooks, and an
  opt-in fail-open stop-review gate.
- **Deliberate, documented gaps:**
  - No session-transcript import (`/gemini:transfer` equivalent) — ACP's
    `externalAgentConfig/import` has no agy counterpart.
  - Review runs are read-only by design: they never pass
    `--dangerously-skip-permissions`.
  - The stop-review gate defaults to OFF (`setup --enable-review-gate`).

## 0.1.0 (2026-07-27) — Original scaffold

- Bash-based preflight guard and `gemini-dispatch` skill for the retired
  `gemini` CLI. Superseded by 0.3.0.
