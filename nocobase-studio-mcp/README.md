# NocoBase Studio MCP

Local stdio MCP server that exposes the NocoBase Studio CLI (`nb-studio`) running inside WSL or Linux.

## Tool

| Tool | Input | Output |
| --- | --- | --- |
| `docs` | `{ command?: string[] }` | CLI command reference, including API method/path/permission when available |
| `run` | `{ args: string[], timeout?: number }` | JSON `{ stdout, stderr, exitCode, signal }` |

Use docs before an unfamiliar command: it reads the connected server's own CLI reference and is marked read-only. For example, { command: ["issue", "get"] } returns the syntax, HTTP method/path, and required NocoBase action when available. Use run for the actual CLI operation; it accepts both reads and writes, so include --json when supported and treat it as state-changing unless the command documentation says otherwise.

The server does not parse nb-studio's JSON output. It captures process output as bytes, decodes UTF-8 and WSL UTF-16 diagnostics, and normalizes non-shell-sized process error codes to `1`. It does not retry commands, so it cannot duplicate a mutation after an uncertain transport failure.

## Execution chain

1. MCP host (OpenCode) starts `node server.js` on Windows.
2. On Windows, `server.js` calls `wsl.exe -u milos -- /home/milos/.local/bin/nb-studio <args>`.
3. On Linux/WSL, `server.js` calls `/home/milos/.local/bin/nb-studio <args>` directly.
4. `nb-studio` runs with the authenticated CLI profile.

## Requirements

- WSL2 Ubuntu distribution running.
- User `milos` present.
- `nb-studio` installed and executable in WSL (`/home/milos/.local/bin/nb-studio`).
- An authenticated `nb-studio` profile (API key).

The executable path can be overridden with `NB_STUDIO_BIN` on Linux. On Windows, use `NB_STUDIO_WSL_PATH`, `NB_STUDIO_WSL_USER` and, if needed, `NB_STUDIO_WSL_EXE`. The per-call timeout defaults to 60 seconds and is limited to 5 minutes.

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

## Verification

```sh
npm test
npm run e2e
```

The E2E command starts this MCP over stdio, checks that docs returns the published schema for issue get, then runs nb-studio --version, whoami --json, project list --json and issue search --limit 1 --json. These checks are read-only and require an authenticated nb-studio profile.

## E2E status (2026-12-19)

- `--version` -> `nb-studio/1.0.0-beta.98 wsl-x64 node-v24.22.3`, exit 0.
- `whoami --json` -> authenticated profile, `Super Admin`.
- `access me --json` -> roles `contributor`, `owner`, superuser.
- Timeout handling: `timeout: 1` returns structured JSON with `signal: "SIGTERM"`.
- Two parallel `run` calls both return structured JSON.
- No mutations used during verification.
