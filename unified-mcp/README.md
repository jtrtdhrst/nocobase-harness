# Unified MCP gateway

One Streamable HTTP MCP endpoint that exposes the combined tool catalogs of several MCP servers.
Tools are namespaced as `<upstream>__<tool>` so Coolify and NocoBase tools can live side by side.

## Endpoints (local installation)

- `https://coolify-mcp.kompaszbiorek.pl/mcp` (Cloudflare Access service token)
- `https://mcp-nocobase.kompaszbiorek.pl/mcp` (Cloudflare Access service token)
- Both hostnames route through the existing Cloudflare tunnel to the local gateway on `127.0.0.1:3108`.
- `/healthz` returns the service status, commit, and per-upstream connection/tool counts.

## Local upstreams

The local Windows installation runs:

- `coolify` (stdio): `node coolify-mcp/node_modules/@masonator/coolify-mcp/dist/index.js` with `COOLIFY_BASE_URL` and `COOLIFY_ACCESS_TOKEN`.
- `studio` (stdio): `node C:\Users\milos\tools\nocobase-studio-mcp\server.js` (21 NocoBase Studio tools, uses `nb-studio` in WSL).
- `harness` (HTTP): `https://mcp-harness.kompaszbiorek.pl/mcp` (5 NocoBase harness tools).

Tool names are `coolify__*`, `studio__*`, and `harness__*`.

## Configuration

Set `UNIFIED_MCP_UPSTREAMS_JSON` (or `UNIFIED_MCP_CONFIG` pointing to a JSON file):

```json
[
  {
    "name": "coolify",
    "transport": "stdio",
    "command": "node",
    "args": ["C:\\Users\\milos\\Projects\\nocobase-harness\\coolify-mcp\\node_modules\\@masonator\\coolify-mcp\\dist\\index.js"]
  },
  {
    "name": "studio",
    "transport": "stdio",
    "command": "node",
    "args": ["C:\\Users\\milos\\tools\\nocobase-studio-mcp\\server.js"]
  },
  {
    "name": "harness",
    "transport": "http",
    "url": "https://mcp-harness.kompaszbiorek.pl/mcp"
  }
]
```

Values of the form `{env:NAME}` are replaced from the environment (useful for `env` and `headers`).

| Variable | Default | Purpose |
| --- | --- | --- |
| `UNIFIED_MCP_PORT` / `PORT` | `3108` | HTTP listen port |
| `UNIFIED_MCP_HOST` / `HOST` | `127.0.0.1` | HTTP listen host |
| `UNIFIED_MCP_PATH` | `/mcp` | MCP endpoint path |
| `UNIFIED_MCP_TOKEN` | unset | Optional bearer token for `/mcp` |
| `UNIFIED_MCP_TOOL_TIMEOUT_MS` | `300000` | Upstream tool call timeout |
| `SOURCE_COMMIT` | unset | Reported by `/healthz` |

## Tests

```powershell
node --test unified-mcp/test.mjs
```

The test starts a mock stdio upstream and a mock HTTP upstream, starts the gateway, lists tools, and calls tools through one MCP client session.
