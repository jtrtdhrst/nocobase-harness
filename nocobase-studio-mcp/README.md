# NocoBase Studio MCP

Local stdio MCP server that exposes the NocoBase Studio CLI (`nb-studio`) running inside WSL Ubuntu.

## Tool

| Tool | Input | Output |
| --- | --- | --- |
| `run` | `{ args: string[], timeout?: number }` | JSON `{ stdout, stderr, exitCode, signal }` |

The server never interprets the CLI output: it forwards arguments and returns the raw result.

## Execution chain

1. MCP host (OpenCode) starts `node server.js` on Windows.
2. `server.js` calls `wsl.exe -u milos -- /home/milos/.local/bin/nb-studio <args>`.
3. `nb-studio` runs inside the WSL2 Ubuntu distribution with the authenticated CLI profile.

## Requirements

- WSL2 Ubuntu distribution running.
- User `milos` present.
- `nb-studio` installed and executable in WSL (`/home/milos/.local/bin/nb-studio`).
- An authenticated `nb-studio` profile (API key).

## Configuration

Registered in the OpenCode config (`opencode.jsonc`) as:

```json
{
  "nocobase-studio-mcp": {
    "type": "local",
    "command": ["node", "<path>\\nocobase-studio-mcp\\server.js"]
  }
}
```

## Build and run

```powershell
npm install
npm start
```

The server is self-contained: the only dependency is `@modelcontextprotocol/sdk`.

## E2E status (2026-12-19)

- `--version` -> `nb-studio/1.0.0-beta.98 wsl-x64 node-v24.22.3`, exit 0.
- `whoami --json` -> authenticated profile, `Super Admin`.
- `access me --json` -> roles `contributor`, `owner`, superuser.
- Timeout handling: `timeout: 1` returns structured JSON with `signal: "SIGTERM"`.
- Two parallel `run` calls both return structured JSON.
- No mutations used during verification.
