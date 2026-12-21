# Coolify MCP

MCP server for the Coolify API (Coolify v4), backed by `@masonator/coolify-mcp` 3.10.2 (`supergateway` 4.5.0 for HTTP transport).

## Endpoints

| Transport | URL | Auth |
| --- | --- | --- |
| Remote HTTP (deployed) | `https://mcp-coolify.kompaszbiorek.pl/mcp` | Cloudflare Access service token headers |
| Health | `https://mcp-coolify.kompaszbiorek.pl/healthz` | Cloudflare Access service token headers |
| Local stdio (OpenCode) | `node coolify-mcp/node_modules/@masonator/coolify-mcp/dist/index.js` | `COOLIFY_BASE_URL`, `COOLIFY_ACCESS_TOKEN` |
| Local HTTP wrapper | `node coolify-mcp/http-server.mjs` | same env as Docker |

## Deployment

- Coolify application `coolify-mcp` in project `nocobase-harness`, built from this directory (`base_directory: /coolify-mcp`, `Dockerfile`) on every merge to `main` via the GitHub webhook.
- Runtime env: `COOLIFY_BASE_URL=http://coolify:8080` (Coolify API from inside the Coolify network), `COOLIFY_ACCESS_TOKEN` (Coolify API bearer token), `MCP_PUBLIC_URL=https://mcp-coolify.kompaszbiorek.pl`, `PORT=8000`.
- `http-server.mjs` spawns `supergateway` (stdio -> Streamable HTTP on internal `127.0.0.1:3108/mcp`), streams `/mcp` to the public listener and serves `GET /healthz` as `{"ok":true,"service":"coolify-mcp","transport":"http","commit":"<SOURCE_COMMIT>"}`. Without `MCP_ALLOW_INSECURE_HTTP=true`, `MCP_PUBLIC_URL` must be `https://`.
- Cloudflare edge: DNS CNAME `mcp-coolify.kompaszbiorek.pl` -> tunnel `46ca7433-30e3-440c-b679-8504424df114`, tunnel ingress -> Traefik with Host `coolify-mcp.46.205.204.6.sslip.io`, Cloudflare Access app with dedicated service token.

## Tools

46 tools (47 with `COOLIFY_INSTANCES`): applications, databases, services, deployments, env vars, logs, backups, storages, scheduled tasks, projects, environments, servers, destinations, private keys, GitHub apps, teams, tags, cloud tokens, Hetzner helpers, system diagnostics and docs search. Destructive operations are annotated; `COOLIFY_MCP_REQUIRE_HUMAN=1` blocks unguarded destructive calls.

## Tests

- `npm ci && npm test` runs `test-tools.js` (stdio, >=40 tools, version) and `test-http.js` (`http-server.mjs` wrapper: `/healthz`, MCP initialize, tools/list, `get_mcp_version`).
- CI runs both plus the Docker build of `coolify-mcp/`.
- Live E2E (`e2e-live.js`) waits for the merged `main` commit on `/healthz`, then drives the public MCP endpoint (catalog + read checks + disposable lifecycle when tokens allow).
