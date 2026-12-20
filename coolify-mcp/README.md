# Coolify MCP

Local stdio MCP server for operating a self-hosted Coolify instance through its REST API. Based on the third-party package `@masonator/coolify-mcp` (v3.10.2), pinned to the tested lockfile version; the source is not vendored here. Upstream v3.10.2 includes security fixes for credential-bearing base URLs and masking values returned by environment-variable writes.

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

## Operational workflow

- Start with get_infrastructure_overview or system with action "list_resources" to establish the current state.
- Resolve a resource by exact name/domain and confirm its UUID before any write. Use diagnose_app or diagnose_server before restart/deploy; use logs with a bounded lines value to inspect failures.
- Treat deploy, restart, environment updates, deletes, backups and cloud provisioning as state-changing operations. Make the narrowest requested change, then read the resource/deployment back.
- Keep environment-variable reads masked. Pass reveal: true only when the user explicitly needs plaintext, and never echo access tokens into logs or command output.

## Build and run

```powershell
npm ci
npm start
```

`npm start` runs the `coolify-mcp` binary provided by `@masonator/coolify-mcp`.

## E2E status (2026-12-20)

- The repository package is pinned to @masonator/coolify-mcp@3.10.2 and the lockfile resolves that exact version.
- The connected Codex Colify tool reports MCP 3.10.1 and Coolify API 4.7.5; this is a separate live runtime from the package managed by this repository.
- Read-only infrastructure overview and issue scan both returned structured data. The scan currently reports unhealthy and exited resources, so a successful MCP call does not imply the infrastructure is healthy.
- Do not use the third-party package version as the Coolify API version; verify both independently with get_mcp_version and get_version.
