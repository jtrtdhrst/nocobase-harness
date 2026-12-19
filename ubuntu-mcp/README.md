# Ubuntu MCP

Local stdio MCP server that executes shell commands as root on the WSL Ubuntu distribution.

## Tool

| Tool | Input | Output |
| --- | --- | --- |
| `run_command` | `{ command: string, timeout?: number }` | stdout, stderr, exit code |

The tool is declared destructive (`destructiveHint: true`): it runs arbitrary commands as root.

## Execution chain

1. MCP host starts `node server.js` on Windows.
2. `server.js` executes the command inside Ubuntu via WSL.

## Requirements

- WSL2 Ubuntu distribution running.
- Root access available inside the distribution (WSL default).

## Configuration

Not registered in the current OpenCode config; start it manually if needed:

```json
{
  "ubuntu-mcp": {
    "type": "local",
    "command": ["node", "<path>\\ubuntu-mcp\\server.js"]
  }
}
```

## Verification status (2026-12-19)

The Ubuntu host itself was verified E2E: WSL2 running, `nb-studio` executable, Node 24.22.3, npm 11.19.1, Docker 29.10.0 with healthy containers, 13% disk usage on the WSL root, working DNS.

`run_command` was not exercised as part of the MCP E2E run because the server is not registered in the active configuration.
