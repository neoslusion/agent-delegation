# Configuration

Install the plugin in your coding host, then initialize and preview a project setup:

```sh
node scripts/agent-runner.mjs configure --cwd /path/to/project --host codex --dry-run
node scripts/agent-runner.mjs configure --cwd /path/to/project --host codex
node scripts/agent-runner.mjs start --cwd /path/to/project --dry-run
node scripts/agent-runner.mjs start --cwd /path/to/project
```

Use `--host claude` for Claude Code. Restart the host after changing its native agent definitions or parent model. Keep project-specific choices in `.agent-delegation.json`. The [example configuration](../examples/agent-delegation.json) includes a parent model, a writer, an advisor, and a supervisor with verification. Treat unfamiliar project configuration as executable. [Trust boundaries](security.md)

## Per-user models

Claude Code offers `/models` and `/agent-delegation:models ask`. The runner also manages the per-user configuration, which applies in projects without a project file:

```sh
node scripts/agent-runner.mjs models
node scripts/agent-runner.mjs models set writer --executor opencode --model PROVIDER/MODEL
node scripts/agent-runner.mjs models unset writer
node scripts/agent-runner.mjs route --role writer --host claude --json
```

Choose models available to your accounts. Use `config --json` for the effective configuration, `route` for the resolved worker, and `providers --probe` to check availability. [ACP workers](acp-workers.md)

## Workflow choices

Set `automation.mode` to `manual` when the host should delegate only on request. Keep `auto` for ordinary prompts with bounded delegation. Use separate worktrees or disjoint files for concurrent writers. Select [supervisor mode](supervisor.md) when you want the runner to own isolation and integration.

Select `transport: auto` to prefer native agents on the matching host. Native agent permissions depend on that host's active policy. Use an explicit external integration when you need its specific approval or control surface.

Use `advisorRole` for a separate read-only opinion when the assignment merits review. If it flags a blocker, use the task's evidence to decide whether to continue. Select an independent reviewer and supply acceptance checks before integrating sensitive changes.
