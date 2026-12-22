import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "server.mjs");

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(url, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      const body = await response.json();
      if (predicate(body)) return body;
      lastError = JSON.stringify(body);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Health check timed out: ${lastError}`);
}

async function startNocoBaseMock() {
  let receivedApiKey = "";
  const server = createServer((request, response) => {
    if (request.url === "/main/api/users?page=999999&pageSize=1") {
      receivedApiKey = String(request.headers["x-api-key"] || "");
      const status = receivedApiKey === "harness-e2e-test-key" ? 200 : 401;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(status === 200 ? { data: [] } : { error: "missing API key" }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    receivedApiKey: () => receivedApiKey,
  };
}

test("default built-in upstreams expose all Coolify, NocoBase and harness tools", async () => {
  const backend = await startNocoBaseMock();
  const port = await freePort();
  const env = { ...process.env };
  delete env.UNIFIED_MCP_UPSTREAMS_JSON;
  delete env.UNIFIED_MCP_CONFIG;
  const child = spawn(process.execPath, [serverPath], {
    cwd: here,
    env: {
      ...env,
      UNIFIED_MCP_HOST: "127.0.0.1",
      UNIFIED_MCP_PORT: String(port),
      SOURCE_COMMIT: "default-test-commit",
      COOLIFY_BASE_URL: "http://127.0.0.1:9",
      COOLIFY_ACCESS_TOKEN: "catalog-smoke-placeholder",
      NOCOBASE_URL: backend.url,
      NOCOBASE_BASE_PATH: "/main",
      NOCOBASE_API_KEY: "",
      NB_STUDIO_API_KEY: "harness-e2e-test-key",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  try {
    const health = await waitForHealth(
      `http://127.0.0.1:${port}/healthz`,
      (body) => body.service === "unified-mcp" && body.tools === 72,
      45000,
    );
    assert.equal(health.commit, "default-test-commit");
    assert.deepEqual(
      health.upstreams.map((upstream) => [upstream.name, upstream.connected, upstream.toolCount]),
      [
        ["coolify", true, 46],
        ["nocobase", true, 21],
        ["harness", true, 5],
      ],
    );

    const client = new Client({ name: "unified-mcp-default-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      assert.equal(listed.tools.length, 72);
      const names = listed.tools.map((tool) => tool.name);
      assert.equal(new Set(names).size, names.length);
      assert.ok(names.includes("coolify__get_mcp_version"));
      assert.ok(names.includes("nocobase__issue_status_list"));
      assert.ok(names.includes("harness__list_e2e_scenarios"));

      const coolifyVersion = await client.callTool({ name: "coolify__get_mcp_version", arguments: {} });
      assert.notEqual(coolifyVersion.isError, true);
      assert.match(coolifyVersion.content[0].text, /3\.10\.2/);

      const scenarios = await client.callTool({ name: "harness__list_e2e_scenarios", arguments: {} });
      assert.notEqual(scenarios.isError, true);
      assert.deepEqual(
        JSON.parse(scenarios.content[0].text).map((scenario) => scenario.name),
        ["health", "api-document", "users"],
      );

      const authProbe = await client.callTool({
        name: "harness__nocobase_request",
        arguments: { method: "GET", path: "users?page=999999&pageSize=1" },
      });
      assert.notEqual(authProbe.isError, true);
      assert.equal(backend.receivedApiKey(), "harness-e2e-test-key");
    } finally {
      await client.close();
    }

    const coolifyClient = new Client({ name: "unified-mcp-coolify-profile-test", version: "1.0.0" });
    await coolifyClient.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/coolify/mcp`)),
    );
    try {
      const listed = await coolifyClient.listTools();
      const names = listed.tools.map((tool) => tool.name);
      assert.equal(listed.tools.length, 46);
      assert.ok(names.every((name) => name.startsWith("coolify__")));
      const forbidden = await coolifyClient.callTool({ name: "nocobase__issue_status_list", arguments: {} });
      assert.equal(forbidden.isError, true);
      assert.match(forbidden.content[0].text, /Unknown tool/);
      const forbiddenDotted = await coolifyClient.callTool({ name: "nocobase.run", arguments: {} });
      assert.equal(forbiddenDotted.isError, true);
      assert.match(forbiddenDotted.content[0].text, /Unknown tool/);
    } finally {
      await coolifyClient.close();
    }

    const nocobaseClient = new Client({ name: "unified-mcp-nocobase-profile-test", version: "1.0.0" });
    await nocobaseClient.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/nocobase/mcp`)),
    );
    try {
      const listed = await nocobaseClient.listTools();
      const names = listed.tools.map((tool) => tool.name);
      assert.equal(listed.tools.length, 26);
      assert.equal(names.filter((name) => name.startsWith("nocobase__")).length, 21);
      assert.equal(names.filter((name) => name.startsWith("harness__")).length, 5);
      assert.ok(names.every((name) => name.startsWith("nocobase__") || name.startsWith("harness__")));
      const forbidden = await nocobaseClient.callTool({ name: "coolify__get_version", arguments: {} });
      assert.equal(forbidden.isError, true);
      assert.match(forbidden.content[0].text, /Unknown tool/);
    } finally {
      await nocobaseClient.close();
    }
  } finally {
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    await new Promise((resolve) => backend.server.close(resolve));
  }
  assert.match(stderr, /listening on http:\/\/127\.0\.0\.1:/);
});
