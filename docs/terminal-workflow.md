# Terminal workflow

Use a fixed project directory and parent ID for external tasks. From the repository or installed plugin, run:

```sh
node scripts/agent-runner.mjs help
node scripts/agent-runner.mjs delegate --role executor --session-id PARENT --prompt-file task.md --json
node scripts/agent-runner.mjs wait TASK --session-id PARENT --json
node scripts/agent-runner.mjs follow-up TASK --session-id PARENT --prompt-file correction.md --json
```

Give the worker the objective, ownership, acceptance criteria and any evidence it needs from your conversation. Inspect the saved result and the actual changes before accepting it. Keep the same route for a correction and use `--fresh` with a complete assignment for an independent review. Coordinate generic writers' file ownership or use [supervisor mode](supervisor.md).

Claude Code MCP dispatch returns a `wakeCommand`. To resume the parent on completion, run it through background Bash where your host allows task-exit notifications. Otherwise use a bounded `task_wait`. Session hooks deliver scoped events on the next user prompt.

Use the [task management guide](task-management.md) to pass acceptance checks, diagnose interrupted work, or evaluate ordinary prompts.
