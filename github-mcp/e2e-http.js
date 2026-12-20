import assert from "node:assert/strict";

const endpoint = process.env.GITHUB_MCP_E2E_URL || "http://127.0.0.1:8082";
const protocolVersion = "2025-03-26";
const authorization = `Bearer ghp_${"0".repeat(36)}`;
let sessionId;

async function post(message) {
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    authorization,
    "mcp-protocol-version": protocolVersion,
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;

  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(15000),
  });
  const createdSession = response.headers.get("mcp-session-id");
  if (createdSession) sessionId = createdSession;
  const body = await response.text();
  if (!response.ok) throw new Error(`MCP HTTP request returned ${response.status}: ${body.slice(0, 400)}`);
  if (!body) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    const data = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .map((value) => JSON.parse(value));
    return data.find((item) => item.id === message.id) ?? data.at(-1);
  }
}

async function main() {
  const readyDeadline = Date.now() + 30000;
  while (Date.now() < readyDeadline) {
    try {
      await fetch(endpoint, { signal: AbortSignal.timeout(1000) });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  assert.ok(Date.now() < readyDeadline, "GitHub MCP HTTP server did not become ready");

  const initialized = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "github-mcp-catalog-e2e", version: "1.0.0" },
    },
  });
  assert.equal(initialized?.id, 1, "server should answer MCP initialize");
  assert.ok(initialized.result?.serverInfo?.name, "initialize should return server info");

  const notificationHeaders = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    authorization,
    "mcp-protocol-version": protocolVersion,
  };
  if (sessionId) notificationHeaders["mcp-session-id"] = sessionId;
  const notification = await fetch(endpoint, {
    method: "POST",
    headers: notificationHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    signal: AbortSignal.timeout(15000),
  });
  const notificationBody = await notification.text();
  assert.ok(notification.ok, `initialized notification failed (${notification.status}): ${notificationBody.slice(0, 400)}`);

  const listed = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.equal(listed?.id, 2, "server should answer tools/list");
  const tools = listed.result?.tools;
  assert.ok(Array.isArray(tools), "tools/list should return a tools array");
  assert.ok(tools.length >= 90, `expected the GitHub all-toolsets catalog, got ${tools.length}`);
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length, "tool names should be unique");
  assert.ok(tools.every((tool) =>
    typeof tool.name === "string" && tool.name.length > 0 &&
    tool.inputSchema && tool.inputSchema.type === "object"
  ), "every tool should publish a valid object input schema");
  console.log(`E2E PASS — HTTP MCP initialized and listed ${tools.length} tools with valid schemas`);

  if (sessionId) {
    await fetch(endpoint, {
      method: "DELETE",
      headers: { "mcp-protocol-version": protocolVersion, "mcp-session-id": sessionId },
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(`E2E FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
