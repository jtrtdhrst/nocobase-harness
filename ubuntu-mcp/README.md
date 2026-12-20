# Ubuntu MCP

Local stdio MCP server that executes shell commands as root on the WSL Ubuntu distribution.

## Tool

| Tool | Input | Output |
| --- | --- | --- |
| `inspect_environment` | no arguments | Read-only Ubuntu, WSL, disk and Docker preflight |
| `run_command` | `{ command: string, timeout?: number }` | stdout, stderr, exit code and signal |

`inspect_environment` is marked read-only and reports only host basics. `run_command` is declared destructive (`destructiveHint: true`): it runs arbitrary commands as root. Start with the preflight when a build or deployment depends on WSL/Docker, then use `run_command` for the specific operation.

## Execution chain

1. MCP host starts `node server.js` on Windows.
2. `server.js` executes the command inside Ubuntu via WSL.

## Requirements

- WSL2 Ubuntu distribution running.
- Root access available inside the distribution (WSL default).
- `UBUNTU_WSL_EXE` and `UBUNTU_WSL_USER` can override `wsl.exe` and the default `root` user.
- Commands are limited to 8192 characters; timeout defaults to 30 seconds and is capped at 5 minutes.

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

The Ubuntu host itself was healthy at the last live check: WSL2 running, Docker 29.10.0 with healthy containers, working DNS. Automated tests cover the read-only preflight, argument validation, WSL invocation, UTF-16 WSL diagnostics, and process error-code normalization. The preflight does not inspect environment variables or file contents.
