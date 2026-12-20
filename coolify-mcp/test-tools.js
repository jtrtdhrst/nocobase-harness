const assert = require("node:assert/strict");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");

const serverPath = path.join(__dirname, "node_modules", "@masonator", "coolify-mcp", "dist", "index.js");
const child = spawn(process.execPath, [serverPath], {
  env: {
    ...process.env,
    COOLIFY_BASE_URL: "http://127.0.0.1:9",
    COOLIFY_ACCESS_TOKEN: "catalog-smoke-placeholder",
  },
  stdio: ["pipe", "pipe", "pipe"],
});
const pending = new Map();
let stderrOutput = "";
const lines = readline.createInterface({ input: child.stdout });

child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderrOutput = (stderrOutput + chunk).slice(-4096);
});

function stderrDetails() {
  const trimmed = stderrOutput.trim();
  return trimmed ? `\nCoolify MCP stderr:\n${trimmed}` : "";
}

function failPending(message) {
  for (const [id, request] of pending) {
    clearTimeout(request.timer);
    request.reject(new Error(`${message}${stderrDetails()}`));
  }
  pending.clear();
}

child.on("error", (error) => {
  failPending(`Unable to start Coolify MCP: ${error.message}`);
});

lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id !== undefined && pending.has(message.id)) {
    const { resolve, reject, timer } = pending.get(message.id);
    clearTimeout(timer);
    pending.delete(message.id);
    if (message.error) reject(new Error(`MCP request ${message.id} failed: ${message.error.message}`));
    else resolve(message.result);
  }
});

child.on("exit", (code) => {
  failPending(`Coolify MCP exited before replying (code ${code})`);
});

function request(id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for MCP ${method}${stderrDetails()}`));
      child.kill();
    }, 10000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

async function main() {
  try {
    const initialized = await request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "coolify-mcp-catalog-e2e", version: "1.0.0" },
    });
    assert.ok(initialized.serverInfo?.name, "server should return MCP server info");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    const response = await request(2, "tools/list");
    const tools = response.tools;
    assert.ok(Array.isArray(tools), "tools/list should return a tools array");
    assert.ok(tools.length >= 40, `expected the Coolify tool catalog, got ${tools.length}`);
    assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length, "tool names should be unique");
    assert.ok(tools.every((tool) =>
      typeof tool.name === "string" && tool.name.length > 0 &&
      tool.inputSchema && tool.inputSchema.type === "object"
    ), "every tool should publish a valid object input schema");

    const versionTool = tools.find((tool) => tool.name === "get_mcp_version");
    assert.ok(versionTool, "tool catalog should include get_mcp_version");
    const versionResult = await request(3, "tools/call", {
      name: "get_mcp_version",
      arguments: {},
    });
    assert.ok(versionResult.isError !== true, "get_mcp_version should succeed without calling Coolify");
    const versionText = versionResult.content?.find((item) => item.type === "text")?.text;
    assert.ok(versionText, "get_mcp_version should return text content");
    const versionPayload = JSON.parse(versionText);
    const expectedVersion = require("./package-lock.json").packages?.["node_modules/@masonator/coolify-mcp"]?.version;
    assert.ok(expectedVersion, "package lock should pin the Coolify MCP version");
    assert.equal(versionPayload.version, expectedVersion, "runtime MCP version should match package-lock.json");

    console.log(`E2E PASS — MCP initialized, listed ${tools.length} tools and executed get_mcp_version ${expectedVersion}`);
  } finally {
    lines.close();
    child.kill();
  }
}

main().catch((error) => {
  console.error(`E2E FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
