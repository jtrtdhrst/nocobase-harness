# Coolify MCP

Local stdio MCP server for operating a self-hosted Coolify instance through its REST API. Based on the third-party package `@masonator/coolify-mcp` (v3.10.2 in `package-lock.json`); the source is not vendored here.

## Entry point

`node <local-mcps>\\coolify-mcp\\dist\\index.js`

## Configuration (environment variable names only)

| Variable | Purpose |
| --- | --- |
| `COOLIFY_BASE_URL` | Coolify API base URL |
| `COOLIFY_ACCESS_TOKEN` | Coolify API token |

Secrets live in the OpenCode config on the workstation and must never be committed.

## Capabilities

46 tools across applications, databases, services, deployments, servers, projects, environments, tags, environment variables and documentation search. Highlights:

- `get_infrastructure_overview`, `find_issues`
- `diagnose_app`, `diagnose_server`
- `deploy`, `deployment`, `application_logs` / `logs`

## Build and run

```powershell
npm install
npm start
```

`npm start` runs the `coolify-mcp` binary provided by `@masonator/coolify-mcp`.

## E2E status (2026-12-20)

- Local package lock resolves `@masonator/coolify-mcp` to `3.10.2`. A real stdio MCP handshake exposed all 46 tools, and `get_mcp_version` returned `3.10.2` with a non-production placeholder URL/token.
- The connected Coolify MCP endpoint reports `3.10.1`; the Coolify API reports server version `4.7.5`.
- The deployed `coolify-mcp` service was `exited`. Starting its existing application image restored it to `running:healthy`; the image still reports MCP `3.10.1`.

## Previous live checks (2026-12-19)

- Infrastructure overview and `find_issues` return structured data.
- `diagnose_app` for all three applications: `running:healthy`, no issues.
- The `sablier` service (lazy loading for `nocobase-v3-beta`, `cliproxyapi`, `n8n`) was found `exited`; it was started through Coolify and is now running with clean startup logs.
- Open infrastructure items: Traefik update available (3.7.19 -> 3.8.0).
