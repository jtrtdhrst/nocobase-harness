# OpenCode MCP profiles for two execution agents

This gateway can give two OpenCode runtimes different GitHub permissions. Keep the upstream credentials on the gateway and give each runtime only its own gateway token.

## Gateway profiles

Store these values as secrets in the gateway deployment. Replace the host placeholder with the remote GitHub MCP endpoint already used by your setup.

```dotenv
MCP_GATEWAY_UPSTREAMS_JSON='[{"name":"github","url":"https://<github-mcp-host>/mcp","headers":{"CF-Access-Client-Id":"{env:GH_CF_ACCESS_CLIENT_ID}","CF-Access-Client-Secret":"{env:GH_CF_ACCESS_CLIENT_SECRET}"}}]'
MCP_GATEWAY_PROFILES_JSON='{"builder":["github__*"],"reviewer":["github__get_*","github__list_*","github__search_*","github__fetch_*"]}'
MCP_GATEWAY_PROFILE_TOKEN_ENVS_JSON='{"builder":"MCP_GATEWAY_TOKEN_BUILDER","reviewer":"MCP_GATEWAY_TOKEN_REVIEWER"}'
```

The builder profile can use the upstream's full tool set. The reviewer profile can inspect get, list, search, and fetch results, including file content, PR patches, and Actions logs when the upstream exposes those tools. These are name-pattern filters, not a safety classifier: inspect the upstream catalog and narrow the reviewer allow list to exact read-only tool names before activation. Keep the GitHub token held by the gateway restricted to the two project repositories.

## Builder OpenCode config

Place this server entry in the builder runtime's global OpenCode config, usually ~/.config/opencode/opencode.json. Set NB_MCP_GATEWAY_TOKEN in that runtime's secret environment to the builder token.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "nocobase-gateway": {
        "type": "remote",
        "url": "https://<gateway-host>/gateway/mcp",
        "oauth": false,
        "protocol": "legacy",
        "headers": {
          "Authorization": "Bearer {env:NB_MCP_GATEWAY_TOKEN}"
        }
      }
    }
  }
}
```

## Reviewer OpenCode config

Place the same server entry in the reviewer runtime's own global OpenCode config. Set NB_MCP_GATEWAY_TOKEN there to the reviewer token. Keeping the same variable name lets each isolated runtime use its own value.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "nocobase-gateway": {
        "type": "remote",
        "url": "https://<gateway-host>/gateway/mcp",
        "oauth": false,
        "protocol": "legacy",
        "headers": {
          "Authorization": "Bearer {env:NB_MCP_GATEWAY_TOKEN}"
        }
      }
    }
  }
}
```

In NocoBase Studio, describe the first OpenCode Agent as feature implementation and code changes, and the second as code review, test execution, and CI investigation. Assign the reviewer to review work independently of the builder. A gateway profile controls only the remote GitHub tools; local stdio tools still need their own runtime-level setup and permissions.

After deploying the gateway, verify each runtime separately with opencode mcp list. The builder should list the write-capable GitHub tools, while the reviewer should see only the configured read-only tools.
