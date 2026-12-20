const assert = require("node:assert/strict");
const path = require("node:path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

function decodeToolResult(result, command) {
  if (result.isError) throw new Error(`${command}: MCP returned an error`);
  const entry = result.content?.find((item) => item.type === "text");
  if (!entry?.text) throw new Error(`${command}: MCP returned no text content`);
  const payload = JSON.parse(entry.text);
  if (payload.exitCode !== 0) {
    throw new Error(`${command}: exit ${payload.exitCode}${payload.stderr ? `: ${payload.stderr}` : ""}`);
  }
  return payload;
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, "server.js")],
    env: process.env,
  });
  const client = new Client({ name: "nocobase-studio-mcp-e2e", version: "1.0.0" });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["run"]);

    const commands = [
      ["--version"],
      ["whoami", "--json"],
      ["project", "list", "--json"],
      ["issue", "search", "--limit", "1", "--json"],
    ];
    for (const args of commands) {
      const command = args.join(" ");
      decodeToolResult(await client.callTool({ name: "run", arguments: { args } }), command);
      console.log(`PASS ${command}`);
    }
    console.log(`E2E PASS — ${tools.length} MCP tool, ${commands.length} read-only CLI commands`);
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(`E2E FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
