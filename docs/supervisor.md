# Supervisor mode

Start from a committed Git checkout and ensure dependencies are available to processes in new worktrees. Workers see tracked files from the baseline commit. Use `--allow-dirty` only when you intend to exclude uncommitted changes from their starting point.

```sh
node scripts/agent-runner.mjs run --task-file task.md --approve-all --json
node scripts/agent-runner.mjs run --resume --supervisor-id ID --approve-all --json
node scripts/agent-runner.mjs cancel ID
```

Use `--no-integrate` to collect and verify proposed patches without applying them to the parent checkout. Set `supervisor.verifyCommands` in the [example configuration](../examples/agent-delegation.json) and choose commands that exercise the behavior your task requests. Configured checks require `--approve-all`, including on resume and with `--no-integrate`. [Trust boundaries](security.md)
