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
- `UBUNTU_WSL_EXE` and `UBUNTU_WSL_USER` can override `wsl.exe` and the default `root` user.
- Commands are limited to 8192 characters; timeout defaults to 30 seconds and is capped at 5 minutes.
- A timed-out process returns `timedOut: true`, exit code `124` and a clear stderr message, preserving any partial output.

## Configuration

Registered in the OpenCode config (`opencode.jsonc`) as:

```json
{
  "ubuntu-mcp": {
    "type": "local",
    "command": ["node", "<path>\\ubuntu-mcp\\server.js"]
  }
}
```

## Build and run

```powershell
npm install
npm start
```

The server is self-contained: the only dependency is `@modelcontextprotocol/sdk`.

## Verification status (2026-12-19)

`run_command` verified E2E through an MCP stdio client and through the OpenCode Code Mode namespace `ubuntu-mcp`:

- Identity: `whoami` -> `root`, `id -u` -> `0`.
- Environment: kernel `6.6.87.2-microsoft-standard-WSL2`, Node `v24.22.3`, WSL root disk 13% used.
- Timeout handling: `sleep 5` with `timeout: 500` returns structured JSON with `signal: "SIGTERM"`.

The Ubuntu host itself was healthy at the last live check: WSL2 running, Docker 29.10.0 with healthy containers, working DNS. Automated tests cover argument validation, WSL invocation, UTF-16 WSL diagnostics, and process error-code normalization.
