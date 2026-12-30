# unified-mcp

Self-contained MCP gateway for Coolify and NocoBase, exposed over Streamable HTTP on `http://127.0.0.1:3108`.

## Layout

- `server.mjs` - Streamable HTTP gateway; namespaces tools as `<upstream>__<tool>` and selects a profile per endpoint.
- `harness/server.mjs` - 5 NocoBase harness tools (`nocobase_health`, `nocobase_request`, `list_e2e_scenarios`, `run_e2e_scenario`, `run_all_e2e_scenarios`).
- `studio/server.js` - 21 NocoBase Studio tools (CLI bridge + issue tools + project memory + knowledge).
- `scripts/patch-upstream.mjs` - postinstall patches for `@masonator/coolify-mcp` 3.10.2.
- `test.mjs`, `test-default.mjs`, `test-tools.cjs`, `test-patches.cjs`, `studio/server.test.js`, `studio/e2e.js` - automated tests.
- `e2e-live.js` - live probe for the deployed endpoints.

## Endpoint profiles

All upstreams run in one process; each endpoint exposes only its own catalog:

| Endpoint | Profile | Upstreams | Tools |
| --- | --- | --- | ---: |
| `https://coolify-mcp.kompaszbiorek.pl/mcp` | `coolify` | coolify | 46 |
| `https://mcp-nocobase.kompaszbiorek.pl/mcp` | `nocobase` | nocobase, harness | 26 |
| localhost `/mcp` (no known Host) | `all` | all | 72 |

Local aliases without Host routing: `/coolify/mcp` and `/nocobase/mcp`.

## Built-in upstreams

No upstream JSON file is required. Defaults:

1. `coolify` - stdio `node node_modules/@masonator/coolify-mcp/dist/index.js`
   - `COOLIFY_BASE_URL` (default `http://127.0.0.1:8000`)
   - `COOLIFY_ACCESS_TOKEN` (required for live calls)
2. `nocobase` - stdio `node studio/server.js`
   - On Windows calls `wsl.exe -u milos -- /home/milos/.local/bin/nb-studio`
   - On Linux calls `nb-studio` (`NB_STUDIO_BIN` override)
3. `harness` - stdio `node harness/server.mjs`
   - `NOCOBASE_URL` (default `https://nocobase-git-hooks.kompaszbiorek.pl`)
   - `NOCOBASE_BASE_PATH` (default `/main`)
   - `NOCOBASE_API_KEY` or the `NB_STUDIO_API_KEY` alias for authenticated API probes; without credentials, E2E verifies protected routes reject anonymous requests
   - Optional `NOCOBASE_USERNAME` and `NOCOBASE_PASSWORD` sign-in fallback

Optional override: `UNIFIED_MCP_UPSTREAMS_JSON` or `UNIFIED_MCP_CONFIG` (same format as tests).

## HTTP server env

| Variable | Default | Purpose |
| --- | --- | --- |
| `UNIFIED_MCP_PORT` / `PORT` | `3108` | Listen port |
| `UNIFIED_MCP_HOST` / `HOST` | `127.0.0.1` | Listen host |
| `UNIFIED_MCP_PATH` | `/mcp` | MCP path |
| `UNIFIED_MCP_TOKEN` | empty | Optional bearer auth for `/mcp` |
| `UNIFIED_MCP_TOOL_TIMEOUT_MS` | `300000` | Tool call timeout |
| `UNIFIED_MCP_CONNECT_TIMEOUT_MS` | `30000` | Upstream connect timeout |
| `SOURCE_COMMIT` / `UNIFIED_MCP_COMMIT` | unset | Commit reported by `/healthz` |

Endpoints:

- `GET /healthz` - `{ok, service:"unified-mcp", transport:"http", commit, profile, tools, upstreams:[{name,transport,connected,toolCount,error}]}`; the Host header selects the profile, and unknown hosts also include a `profiles` breakdown.
- `POST/GET/DELETE /mcp` (Host-routed), `/coolify/mcp`, `/nocobase/mcp` - Streamable HTTP MCP transport.

## Test

```powershell
npm ci
npm test
$env:NB_STUDIO_E2E_MEMORY_ONLY = "1"
node studio/e2e.js
```
