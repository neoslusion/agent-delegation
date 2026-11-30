---
description: Question-driven model picking for delegation roles (per-user configuration)
argument-hint: 'ask'
disable-model-invocation: true
allowed-tools: Bash(node:*), AskUserQuestion
---

Question-driven flow for choosing which provider and model each delegation role uses. Choices are
saved in the per-user configuration, which applies in every project without its own
`.agent-delegation.json`. The interactive in-Claude-Code picker is `/models` (no argument needed).

Raw arguments: `$ARGUMENTS`

Runner: `node "${CLAUDE_PLUGIN_ROOT}/scripts/agent-runner.mjs"`

## Refresh

Run `models --json` with the runner and show the user, compactly:
- one line per provider: installed or missing, auth, model count, error or policy warning (agy is opt-in);
- the full model list per provider, with effort levels, so any of them can be chosen;
- the current role mapping, marking `[not in catalog]` / `[effort not in catalog]`;
- a note if `projectConfig` is set: the per-user mapping does not apply in this project.

## Choose

Unless the argument names a single role, ask which roles to change: the configured ones, plus the
common ones `auditor`, `writer`, `reviewer` and `planner`. The user can type any other role name.

For each role, ask with AskUserQuestion:
1. **Model.** Offer up to three likely picks from the live catalog plus the current value. Say that
   "Other" takes ANY model ID, optionally with `#effort` (for example `opencode/nemotron-3.5-lightning-free`
   or `gpt-5.6-terra#xhigh`). Infer the executor from the ID: `provider/model` IDs belong to OpenCode; the
   Codex and Claude IDs are listed in their catalogs. If an ID is ambiguous or matches no catalog, ask
   which executor it belongs to. Never refuse an unlisted model.
2. **Only when it matters:** transport (`native` uses Claude Code's own subagent for a Claude role,
   `cli` an external worker); effort when the model lists efforts; purpose (`reviewer`, `planner`,
   `explorer`, `advisor` and `monitor` are read-only; `executor` and `tester` can write); and an
   optional `fallback` role; for Claude roles, `startup` (`lean` is the default and cheap; `full` gives the worker the user's MCP servers, plugins and global instructions at roughly 10× the context).

Do not ask questions whose answer would not change anything.

## Save

For each role, run
`models set ROLE --executor E [--model M] [--effort X] [--transport T] [--purpose P] [--fallback F] [--startup lean|full] --json`.
For removals, run `models unset ROLE --json`. Report each result. If a result has a `warning` (unlisted
model), show it, without blocking. If a command fails, show its error; the previous configuration is
kept.

Finish with the final mapping and the configuration file path. A `fallback` is only reported to the
orchestrator when a task fails; it is never switched to automatically.
