import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const serverPath = path.join(here, "server.mjs");
const mockStdioPath = path.join(here, "test", "mock-stdio.mjs");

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

async function waitForHealth(url, predicate, timeoutMs = 15000) {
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
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Health check timed out: ${lastError}`);
}

async function startHttpMock() {
  function createMockServer() {
    const server = new Server(
      { name: "unified-mcp-test-http", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "ping",
          description: "Return pong",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "system",
          description: "Return the system action used by routing tests",
          inputSchema: { type: "object", properties: { action: { type: "string" } } },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      if (request.params.name === "ping") {
        return { content: [{ type: "text", text: "pong" }] };
      }
      if (request.params.name === "system") {
        return { content: [{ type: "text", text: "system:" + (request.params.arguments?.action || "") }] };
      }
      return { isError: true, content: [{ type: "text", text: "unknown tool" }] };
    });
    return server;
  }
  async function readBody(request) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) : undefined;
  }
  const sessions = new Map();
  const httpServer = createServer(async (request, response) => {
    try {
      const body = await readBody(request);
      const header = request.headers["mcp-session-id"];
      const sessionId = Array.isArray(header) ? header[0] : header;
      if (sessionId) {
        const session = sessions.get(sessionId);
        if (!session) {
          response.writeHead(404, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ error: "Unknown session" }));
          return;
        }
        await session.transport.handleRequest(request, response, body);
        return;
      }
      let server;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => sessions.set(id, { server, transport }),
        onsessionclosed: (id) => sessions.delete(id),
      });
      server = createMockServer();
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: String(error) }));
      }
    }
  });
  const port = await freePort();
  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: async () => {
      for (const session of sessions.values()) {
        try {
          await session.transport.close();
        } catch {
          // Ignore close errors.
        }
      }
      sessions.clear();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

test("unified-mcp aggregates stdio and http upstreams behind one MCP endpoint", async (t) => {
  const httpMock = await startHttpMock();
  const port = await freePort();
  const upstreams = [
    {
      name: "nocobase",
      transport: "stdio",
      command: process.execPath,
      args: [mockStdioPath],
      env: { TEST_UPSTREAM_TOKEN: "{env:TEST_UPSTREAM_TOKEN}" },
    },
    {
      name: "http",
      transport: "http",
      url: httpMock.url,
    },
    {
      name: "coolify",
      transport: "http",
      url: httpMock.url,
    },
  ];
  const child = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: {
      ...process.env,
      UNIFIED_MCP_HOST: "127.0.0.1",
      UNIFIED_MCP_PORT: String(port),
      UNIFIED_MCP_UPSTREAMS_JSON: JSON.stringify(upstreams),
      SOURCE_COMMIT: "test-commit",
      TEST_UPSTREAM_TOKEN: "secret-token",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  t.after(async () => {
    child.kill();
    await httpMock.close();
  });

  const health = await waitForHealth(
    `http://127.0.0.1:${port}/healthz`,
    (body) =>
      body.service === "unified-mcp" &&
      body.upstreams?.length === 3 &&
      body.upstreams.every((upstream) => upstream.connected) &&
      body.tools === 8,
  );
  assert.equal(health.ok, true);
  assert.equal(health.commit, "test-commit");
  assert.equal(health.upstreams.find((u) => u.name === "nocobase").toolCount, 4);
  assert.equal(health.upstreams.find((u) => u.name === "http").toolCount, 2);
  assert.equal(health.upstreams.find((u) => u.name === "coolify").toolCount, 2);

  const client = new Client({ name: "unified-mcp-test-client", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  t.after(async () => {
    await client.close();
  });

  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["coolify__ping", "coolify__system", "http__ping", "http__system", "nocobase__echo", "nocobase__env_check", "nocobase__run", "nocobase__studio_overview"]);
  assert.ok(listed.tools.find((tool) => tool.name === "nocobase__echo").description.includes("[nocobase]"));

  const echo = await client.callTool({ name: "nocobase__echo", arguments: { text: "hello" } });
  assert.equal(echo.content[0].text, "echo:hello");

  const legacyRun = await client.callTool({
    name: "run",
    arguments: { args: ["whoami", "--json"], timeout: 10000 },
  });
  assert.equal(legacyRun.content[0].text, "run:whoami --json");

  const dottedRun = await client.callTool({
    name: "nocobase.run",
    arguments: { args: ["whoami", "--json"], timeout: 10000 },
  });
  assert.equal(dottedRun.content[0].text, "run:whoami --json");
  const dottedOverview = await client.callTool({ name: "nocobase.studio_overview", arguments: {} });
  assert.equal(dottedOverview.content[0].text, "studio-overview");

  const envCheck = await client.callTool({ name: "nocobase__env_check", arguments: {} });
  assert.equal(envCheck.content[0].text, "secret-token");

  const ping = await client.callTool({ name: "http__ping", arguments: {} });
  assert.equal(ping.content[0].text, "pong");
  const colifyAlias = await client.callTool({ name: "colify.system", arguments: { action: "health" } });
  assert.equal(colifyAlias.content[0].text, "system:health");

  const missing = await client.callTool({ name: "nocobase__missing", arguments: {} });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /Unknown tool/);

  const nocobaseProfileClient = new Client({
    name: "unified-mcp-nocobase-profile-test",
    version: "1.0.0",
  });
  await nocobaseProfileClient.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/nocobase/mcp`)),
  );
  try {
    const connectorRun = await nocobaseProfileClient.callTool({
      name: "nocobase.run",
      arguments: { args: ["whoami", "--json"], timeout: 10000 },
    });
    assert.equal(connectorRun.content[0].text, "run:whoami --json");
    const connectorOverview = await nocobaseProfileClient.callTool({
      name: "nocobase.studio_overview",
      arguments: {},
    });
    assert.equal(connectorOverview.content[0].text, "studio-overview");
    const hiddenPing = await nocobaseProfileClient.callTool({
      name: "http__ping",
      arguments: {},
    });
    assert.equal(hiddenPing.isError, true);
    assert.match(hiddenPing.content[0].text, /Unknown tool/);
    const hiddenColify = await nocobaseProfileClient.callTool({
      name: "colify.system",
      arguments: { action: "health" },
    });
    assert.equal(hiddenColify.isError, true);
    assert.match(hiddenColify.content[0].text, /Unknown tool/);
  } finally {
    await nocobaseProfileClient.close();
  }

  const coolifyProfileClient = new Client({
    name: "unified-mcp-coolify-profile-test",
    version: "1.0.0",
  });
  await coolifyProfileClient.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/coolify/mcp`)),
  );
  try {
    const connectorSystem = await coolifyProfileClient.callTool({
      name: "colify.system",
      arguments: { action: "health" },
    });
    assert.equal(connectorSystem.content[0].text, "system:health");
    const hiddenNocoBase = await coolifyProfileClient.callTool({
      name: "nocobase.run",
      arguments: { args: ["whoami", "--json"] },
    });
    assert.equal(hiddenNocoBase.isError, true);
    assert.match(hiddenNocoBase.content[0].text, /Unknown tool/);
  } finally {
    await coolifyProfileClient.close();
  }

  assert.match(stderr, /listening on http:\/\/127\.0\.0\.1:/);
});

test("unified-mcp rejects an empty upstream configuration", async () => {
  const child = spawn(process.execPath, [serverPath], {
    cwd: root,
    env: { ...process.env, UNIFIED_MCP_UPSTREAMS_JSON: "[]", UNIFIED_MCP_CONFIG: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /Upstream configuration must be a non-empty array/);
});
