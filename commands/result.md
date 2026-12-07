---
description: Show the full result of a finished agy job (verdict, findings, next steps)
argument-hint: '<job-id|prefix>'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" result "$ARGUMENTS"`

Return the command output above verbatim.
