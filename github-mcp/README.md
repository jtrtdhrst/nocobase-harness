# GitHub MCP

Remote Streamable HTTP MCP server for the GitHub platform. No code is vendored here; the endpoint is the deployment.

## Endpoint

`https://mcp-github.kompaszbiorek.pl/mcp`

Protected by Cloudflare Access. The OpenCode config sends a Cloudflare Access service token in the headers `CF-Access-Client-Id` and `CF-Access-Client-Secret` (values are secrets and live only in the local OpenCode config).

## Architecture

Client -> Cloudflare Access -> cloudflared tunnel `46ca7433-30e3-440c-b679-8504424df114` -> Traefik (`coolify-proxy`, port 80) -> nginx auth-proxy -> `github-mcp-server http` (port 8082).

- Tunnel ingress is **remotely managed** (Cloudflare dashboard/API): `mcp-github.kompaszbiorek.pl` -> `http://127.0.0.1:80` with `httpHostHeader: github-mcp.46.205.204.6.sslip.io`. A local `~/.cloudflared/*.yml` ingress is ignored for this tunnel.
- Deployed as a Coolify compose service `github-mcp` (project `infra`):
  - `github-mcp`: `ghcr.io/github/github-mcp-server:latest`, command `http --port 8082 --listen-host 0.0.0.0`, `GITHUB_TOOLSETS=all`.
  - `auth-proxy`: `nginx:alpine`, injects `Authorization: Bearer $GITHUB_PERSONAL_ACCESS_TOKEN` toward the MCP server, so the token never leaves Coolify.

## Token

`GITHUB_PERSONAL_ACCESS_TOKEN` (Coolify env var) is a fine-grained PAT restricted to:

- `jtrtdhrst/nocobase-crm`
- `jtrtdhrst/nocobase-harness`

Private repositories outside this allowlist return `404 Not Found`; user-scoped endpoints return `403 Resource not accessible by personal access token`. Public repositories remain readable, as with any unauthenticated GitHub client.

## Configuration shape

```json
{
  "github-mcp": {
    "type": "remote",
    "url": "https://mcp-github.kompaszbiorek.pl/mcp",
    "headers": {
      "CF-Access-Client-Id": "<from secret store>",
      "CF-Access-Client-Secret": "<from secret store>"
    }
  }
}
```

## Build

Nothing to build in this repository: the MCP server is the remote deployment at the endpoint above. The OpenCode client only needs the configuration shown above.

## Capabilities

96 tools covering repositories, file contents, issues, pull requests and reviews, actions, projects, discussions and search.

## E2E status (2026-12-19)

- `get_me` returns the authenticated identity.
- `search_repositories` returns structured results and paginates correctly (pages 1 and 2 disjoint).
- `list_issues` returns `{ issues, pageInfo, totalCount }` for the allowlisted repos.
- `get_file_contents` returns content for the allowlisted repos; private repositories outside the allowlist return a clean `404 Not Found`.
- `list_notifications` is rejected with `403` (the token has no user permissions).
- No rate-limit tool is exposed by this server.
