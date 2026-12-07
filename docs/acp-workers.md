# ACP workers

Set `"integration": "acp"` on an executor or role in `.agent-delegation.json`, or pass
`--integration acp` to `delegate`. The MCP tool accepts `integration: "acp"` too.
This selects the worker transport. The parent host, task records, handoffs and acceptance checks
use the same workflow as the CLI routes.

| Executor | Launch |
| --- | --- |
| `opencode` | Installed `opencode acp`. Override the binary with `OPENCODE_BINARY`. |
| `agy` | Dedicated [Google ACP runtime](antigravity-acp-setup.md), discovered automatically or selected with `AGY_ACP_BINARY`. |
| `codex` | Registry bridge `codex-acp` on PATH, or `CODEX_ACP_BINARY`. |
| `claude` | Registry bridge `claude-agent-acp` on PATH, or `CLAUDE_ACP_BINARY`. |

On Windows, npm creates command shims. Point the runner at the underlying Node entry point
instead, using a separate local install:

```powershell
npm install --prefix ./scratch/acp-bridges --no-save @agentclientprotocol/codex-acp@2.13.0 @agentclientprotocol/claude-agent-acp@0.115.0
$env:CODEX_ACP_BINARY = (Resolve-Path ./scratch/acp-bridges/node_modules/@agentclientprotocol/codex-acp/dist/index.js).Path
$env:CLAUDE_ACP_BINARY = (Resolve-Path ./scratch/acp-bridges/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js).Path
```

```sh
node scripts/agent-runner.mjs providers --executor opencode --integration acp --probe --json
node scripts/agent-runner.mjs delegate "Reply with PONG" --executor opencode --integration acp --session-id acp-demo --wait
```

The probe checks protocol initialization. The bridge or runtime handles authentication.
The runner requires the advertised permission mode before sending a prompt. It sends cancellation
through ACP on `interrupt`, and resumes only if the server advertises resume or load. Model and
effort selections must be advertised by the session. Keep a structured integration for supervisor
roles that need a JSON schema. ACP routes do not offer live steering or automatic model chains.

The [ACP Registry compatibility report](https://github.com/agentclientprotocol/registry/blob/main/.protocol-matrix/latest.md)
covers current registry releases. Installed versions and accounts determine what works locally.
