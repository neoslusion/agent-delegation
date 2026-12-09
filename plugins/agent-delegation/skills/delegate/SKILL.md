---
name: delegate
description: Use configured workers for coding, debugging, or review when project orchestration or the user calls for delegation.
---

If you are a worker or `AGENT_DELEGATION_WORKER=1`, do the assigned task directly. Otherwise the parent owns acceptance and integration.

Resolve `../../scripts/agent-runner.mjs` relative to this skill. Run `config --json` from the project, with its selected `--config` if any. Delegate only on request in manual mode. In auto mode, keep small tasks local and assign substantial, bounded work when useful. Independent implementations with explicit ownership and checks are suitable for parallel delegation. Honor a request to work alone. Stay within `automation.maxParallel` and give concurrent writers disjoint ownership.

Run `route --role NAME --host codex|claude --json`. Use the returned `nativeAgent` with the host's agent tool for a native route. For external work, use the delegation MCP tools when loaded. Otherwise use `node "<runner>" help`, `delegate --prompt-file FILE --role NAME`, and `wait` or `watch`. Pass `--worktree` (MCP `worktree: true`) to isolate parallel edits, then inspect with `diff` (`task_diff`) and integrate with `apply` / `discard` (`task_apply` / `task_discard`). Keep the same project, config, and parent session across calls. Use `run` when the assignment needs supervisor worktrees and independent gates. Use the host's model picker when a configured model is unavailable.

Brief workers with the objective, necessary context, owned files, and acceptance criteria. Use runner checks for authorized verification, give write approval only within the user's scope, and inspect the actual diff and results. Continue the same assignment with its worker or `follow-up`; give a new reviewer a fresh assignment. Redispatch an unavailable role only within the user's routing choices. Report configuration or permission blockers to the parent.
