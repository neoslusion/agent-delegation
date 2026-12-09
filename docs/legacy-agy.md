# Legacy agy plugin

The original Claude Code plugin remains available as `agy@agent-delegation`. Use the regular `agy` CLI and authenticate before running these commands. Review the provider and project trust requirements before sending source code. [Trust boundaries](security.md)

```sh
node scripts/dev/install.mjs
node scripts/dev/install.mjs --check
```

Use `/agy:setup` in Claude Code to check readiness. The stop-review gate is opt-in through `/agy:setup --enable-review-gate`. `/agy:transfer` previews the conversation context that can be passed as a prompt.

For development, use `node scripts/dev/install.mjs` and run the relevant fixture tests under `tests/`. For the dedicated ACP runtime and external worker routing, see [ACP workers](acp-workers.md).
