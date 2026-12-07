---
description: Import current Claude Code session context into agy conversation
argument-hint: '[--source <transcript.jsonl>] [--max-turns <n>]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/transfer-preview.mjs" "$ARGUMENTS"`

Return the context preview above verbatim.
