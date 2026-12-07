# Provider compatibility

Inspect the available routes and installed providers with the runner:

```sh
node scripts/agent-runner.mjs executors --json
node scripts/agent-runner.mjs providers --json
node scripts/agent-runner.mjs providers --role executor --probe --json
```

`--probe` checks the provider's metadata or initialization interface without asking for an inference. Use a real task to verify authentication and model access. See [ACP workers](acp-workers.md) for bridge setup.

## Refreshing a stream fixture

Record NDJSON stdout and separate stderr in a disposable project. Use a prompt that exercises the event under investigation. Replace session IDs, absolute paths, account names and private prompt text with synthetic values. Preserve the event fields, types, and order. Commit the fixture and run the parser tests:

```sh
node --test tests/provider-streams.test.mjs
```

Use `tests/fixtures/events/` for the CLI formats and `tests/fixtures/fake-rpc-provider.mjs` for the App Server and ACP interactions.
