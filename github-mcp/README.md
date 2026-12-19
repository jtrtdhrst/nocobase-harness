# GitHub MCP

Remote Streamable HTTP MCP server for the GitHub platform. No code is vendored here; the endpoint is the deployment.

## Endpoint

`https://mcp-github.kompaszbiorek.pl/mcp`

Protected by Cloudflare Access. The OpenCode config sends a Cloudflare Access service token in the headers `CF-Access-Client-Id` and `CF-Access-Client-Secret` (values are secrets and live only in the local OpenCode config).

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

97 tools covering repositories, file contents, issues, pull requests and reviews, actions, projects, discussions and search.

## E2E status (2026-12-19)

- `get_me` returns the authenticated identity.
- `search_repositories` returns structured results and paginates correctly (pages 1 and 2 disjoint).
- `list_issues` returns `{ issues, pageInfo, totalCount }`.
- `get_file_contents` returns file content; a nonexistent repository returns a clean `404 Not Found` error.
- No rate-limit tool is exposed by this server.
