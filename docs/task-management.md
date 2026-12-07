# Terminal task management

Pass the project's acceptance checks when you delegate. Use a stable request ID for retries of the same assignment. Give changed work a new request ID.

```sh
node scripts/agent-runner.mjs delegate "Fix the parser" --check "npm test" --request-id parser-1 --session-id PARENT --json
node scripts/agent-runner.mjs doctor --session-id PARENT --json
node scripts/agent-runner.mjs doctor TASK --session-id PARENT --repair
```

Before repairing or following up on interrupted work, inspect the task result and current files. Keep the workspace, parent ID and data directory consistent across commands.

## Check providers and configured role models

```sh
node scripts/agent-runner.mjs providers --role executor --probe --json
```

A probe checks the metadata interface. Use a real task with the configured model to check inference and authentication. [Provider compatibility](provider-compatibility.md)

## Evaluate ordinary prompts

Run the evaluator in a disposable project with the plugin installed and authenticated. It records tool calls, task artifacts and checks in a temporary directory.

```sh
node scripts/dev/evaluate-orchestration.mjs --host claude --executor codex --case small-auto
node scripts/dev/evaluate-orchestration.mjs --host claude --executor codex
```

Check the report and raw tool calls when evaluating host behavior. The offline E2E checks runtime mechanics independently of what a model chooses to do.
