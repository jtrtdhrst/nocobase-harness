# NocoBase Harness / Unified MCP

This repository hosts the single, self-contained **Coolify + NocoBase MCP** gateway in `unified-mcp/`, plus the separate `github-mcp/` and `ubuntu-mcp/` companions used by OpenCode.

## Unified MCP

One folder, one package, two public endpoints with separate tool catalogs:

| Endpoint | Profile | Tools |
| --- | --- | ---: |
| `https://coolify-mcp.kompaszbiorek.pl/mcp` | Coolify only | 46 |
| `https://mcp-nocobase.kompaszbiorek.pl/mcp` | NocoBase Studio + harness | 34 |

Both hostnames route through Cloudflare Access and tunnel `46ca7433-30e3-440c-b679-8504424df114` to the local Windows gateway on `http://127.0.0.1:3108`. The gateway runs all three stdio upstreams once; the Host header selects which tool catalog each endpoint exposes:

| Namespace | Tools | Implementation |
| --- | ---: | --- |
| `coolify__*` | 46 | `unified-mcp/node_modules/@masonator/coolify-mcp` (patched on install) |
| `nocobase__*` | 29 | `unified-mcp/studio/server.js` (`nb-studio` CLI bridge) |
| `harness__*` | 5 | `unified-mcp/harness/server.mjs` (NocoBase health, API request, E2E scenarios) |

Local aliases: `http://127.0.0.1:3108/coolify/mcp` (46 tools), `http://127.0.0.1:3108/nocobase/mcp` (34 tools), `http://127.0.0.1:3108/mcp` on localhost (all 80 tools).

No external upstream config file is required. Runtime env:

- `COOLIFY_BASE_URL` default `http://127.0.0.1:8000`
- `COOLIFY_ACCESS_TOKEN` required for Coolify API calls
- `NOCOBASE_URL` default `https://nocobase-git-hooks.kompaszbiorek.pl`
- `NOCOBASE_BASE_PATH` default `/main`
- `NOCOBASE_API_KEY` or `NB_STUDIO_API_KEY` for authenticated NocoBase harness checks; alternatively set both `NOCOBASE_USERNAME` and `NOCOBASE_PASSWORD`
- `NOCOBASE_TIMEOUT_MS` request timeout for harness calls, default `10000`
- `UNIFIED_MCP_PORT` default `3108`, `UNIFIED_MCP_HOST` default `127.0.0.1`
- `SOURCE_COMMIT` reported by `/healthz`

Optional `UNIFIED_MCP_UPSTREAMS_JSON` / `UNIFIED_MCP_CONFIG` override the built-in upstreams for tests.

## Local development

```powershell
cd unified-mcp
npm ci
npm test
$env:NB_STUDIO_E2E_MEMORY_ONLY = "1"
node studio/e2e.js
```

Run the gateway from the repository root:

```powershell
cd unified-mcp
# Load COOLIFY_ACCESS_TOKEN from your local secret manager.
$env:SOURCE_COMMIT = git -C .. rev-parse HEAD
node .\server.mjs
```

The owner's Windows startup script is kept outside this repository. It starts the unified gateway on port `3108` and keeps the local GitHub/Ubuntu gateways on `3105`/`3106`.

## Deployment and verification

- `unified-mcp/` runs locally on Windows; both public endpoints are routed by the remote Cloudflare tunnel to `127.0.0.1:3108`.
- Cloudflare Access apps: `Coolify MCP - Cloudflare Access` for `coolify-mcp.kompaszbiorek.pl` (owner email + Coolify service token), `NocoBase Studio MCP` for `mcp-nocobase.kompaszbiorek.pl` (owner email + Studio service token).
- GitHub Actions `CI` runs `unified-mcp` tests (gateway, default profiles 80/46/34, Coolify patch/catalog checks, Studio unit + memory-only E2E), GitHub MCP catalog E2E and Ubuntu MCP tests.
- GitHub Actions `E2E live` probes the deployed GitHub MCP and the unified endpoint using the Coolify Access token, waiting for `/healthz` to report the merged commit and verifying the endpoint-specific catalog.
- `github-mcp-compose` is the remaining Coolify app for `github-mcp/`; legacy harness/Coolify wrapper apps are retired.

## WSL resource guardrails

Docker/Coolify and NocoBase Studio run in WSL2 Ubuntu on a 16 GB Windows host. Keep `.wslconfig` limits (`memory=8GB`, `processors=4`, `swap=4GB`, mirrored networking) and the Studio compose memory limits (`studio 2048m/2560m`, `postgres 512m/768m`, `gitea 384m/512m`, `net 128m/256m`). Run WSL commands sequentially; parallel `wsl.exe` calls can hang the distro. Recovery: `wsl.exe --shutdown`, wait, then run a single `wsl.exe -d Ubuntu -u milos -- ...` command.
