---
description: Show tracked agy jobs, optionally wait for a specific job to finish
argument-hint: '[<job-id|prefix>] [--all] [--wait] [--timeout-ms <ms>]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" status "$ARGUMENTS"`

Return the command output above verbatim.
