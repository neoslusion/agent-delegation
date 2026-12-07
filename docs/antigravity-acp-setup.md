# Antigravity ACP setup on Windows

The dedicated Google Antigravity ACP runtime has its own sign-in. The setup command can discover it or install it from the official registry. Allow several GB of free disk space. [ACP Registry entry](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json)

```powershell
node scripts/agent-runner.mjs acp-setup --check --json
node scripts/agent-runner.mjs acp-setup --install
node scripts/agent-runner.mjs providers --executor agy --integration acp --probe --json
```

For a shared install, pass `--directory` to setup and set `AGY_ACP_BINARY` to the resulting binary when you launch a host in another project. Check that an interrupted installer has stopped before removing its `install.lock`.

See [ACP workers](acp-workers.md) for route selection and a real-task check.
