import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer as createNodeServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import { createHttpServer } from "../src/http.js";
import { loadMcpGatewayConfig, McpGateway } from "../src/mcp-gateway.js";

interface MockSession {
  transport: StreamableHTTPServerTransport;
}

async function readJsonBody(request: IncomingMessage): Promise<unknown | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

async function listen(server: HttpServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function close(server: HttpServer): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function startMockUpstream(): Promise<{ url: string; server: HttpServer; calls: string[] }> {
  const calls: string[] = [];
  const sessions = new Map<string, MockSession>();
  const tools: Tool[] = [
    {
      name: "search_issues",
      description: "Search repository issues",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "get_issue",
      description: "Read one issue",
      inputSchema: { type: "object", properties: { issue: { type: "number" } }, required: ["issue"] },
      annotations: { readOnlyHint: true },
    },
    {
      name: "list_issues",
      description: "List repository issues",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
    {
      name: "fetch_file",
      description: "Read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      annotations: { readOnlyHint: true },
    },
    {
      name: "delete_issue",
      description: "Delete an issue",
      inputSchema: {
        type: "object",
        properties: { issue: { type: "number" } },
        required: ["issue"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true },
    },
  ];

  const http = createNodeServer(async (request, response) => {
    const header = request.headers["mcp-session-id"];
    const sessionId = Array.isArray(header) ? header[0] : header;
    const existing = sessionId ? sessions.get(sessionId) : undefined;
    if (existing) {
      await existing.transport.handleRequest(request, response, await readJsonBody(request));
      return;
    }
    const protocolServer = new Server(
      { name: "mock-upstream", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    protocolServer.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    protocolServer.setRequestHandler(CallToolRequestSchema, async (call) => {
      calls.push(call.params.name);
      return {
        content: [{ type: "text", text: JSON.stringify(call.params.arguments ?? {}) }],
      };
    });
    let transport!: StreamableHTTPServerTransport;
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { transport });
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
      },
    });
    await protocolServer.connect(transport);
    await transport.handleRequest(request, response, await readJsonBody(request));
  });

  const port = await listen(http);
  return { url: "http://127.0.0.1:" + port + "/mcp", server: http, calls };
}

function gatewayEnvironment(upstreamUrl: string): NodeJS.ProcessEnv {
  return {
    MCP_GATEWAY_UPSTREAMS_JSON: JSON.stringify([
      {
        name: "github",
        url: upstreamUrl,
        headers: { Authorization: "Bearer {env:GITHUB_UPSTREAM_TOKEN}" },
      },
    ]),
    MCP_GATEWAY_PROFILES_JSON: JSON.stringify({
      builder: ["github__*"],
      reviewer: ["github__get_*", "github__list_*", "github__search_*", "github__fetch_*"],
    }),
    MCP_GATEWAY_PROFILE_TOKEN_ENVS_JSON: JSON.stringify({
      builder: "MCP_GATEWAY_TOKEN_BUILDER",
      reviewer: "MCP_GATEWAY_TOKEN_REVIEWER",
    }),
    GITHUB_UPSTREAM_TOKEN: "upstream-secret",
    MCP_GATEWAY_TOKEN_BUILDER: "builder-secret",
    MCP_GATEWAY_TOKEN_REVIEWER: "reviewer-secret",
  };
}

test("gateway config is optional and keeps upstream and client tokens in environment variables", () => {
  assert.equal(loadMcpGatewayConfig({}), undefined);
  const config = loadMcpGatewayConfig(gatewayEnvironment("https://mcp.example.test/mcp"));
  assert.equal(config?.path, "/gateway/mcp");
  assert.equal(config?.upstreams[0]?.headers.Authorization, "Bearer upstream-secret");
  assert.equal(config?.profiles.builder?.token, "builder-secret");
  assert.deepEqual(config?.profiles.reviewer?.allow, ["github__get_*", "github__list_*", "github__search_*", "github__fetch_*"]);
  assert.throws(
    () => loadMcpGatewayConfig({ ...gatewayEnvironment("https://mcp.example.test/mcp"), MCP_GATEWAY_TOKEN_REVIEWER: "" }),
    /MCP_GATEWAY_TOKEN_REVIEWER/,
  );
});

test("Streamable HTTP gateway authenticates profiles, filters tools, preserves schemas, and forwards calls", async () => {
  const upstream = await startMockUpstream();
  const gatewayConfig = loadMcpGatewayConfig(gatewayEnvironment(upstream.url));
  assert.ok(gatewayConfig);
  const gateway = new McpGateway(gatewayConfig);
  await gateway.connect();

  const app = createHttpServer(loadConfig({ HARNESS_TOKEN: "harness-secret" }), gateway);
  const appPort = await listen(app);
  const endpoint = "http://127.0.0.1:" + appPort + gateway.path;
  const unauthenticated = await fetch(endpoint, { method: "GET" });
  assert.equal(unauthenticated.status, 401);

  const rawInitialize = await fetch(endpoint, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      Authorization: "Bearer builder-secret",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "session-binding-test", version: "1.0.0" },
      },
    }),
  });
  assert.equal(rawInitialize.status, 200);
  const sessionId = rawInitialize.headers.get("mcp-session-id");
  assert.ok(sessionId);
  const switchedProfile = await fetch(endpoint, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      Authorization: "Bearer reviewer-secret",
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  assert.equal(switchedProfile.status, 403);
  const crossEndpoint = await fetch("http://127.0.0.1:" + appPort + "/mcp", {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      Authorization: "Bearer harness-secret",
      "mcp-session-id": sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
  });
  assert.equal(crossEndpoint.status, 403);
  const builderTransport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: "Bearer builder-secret" } },
  });
  const reviewerTransport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: "Bearer reviewer-secret" } },
  });
  const builder = new Client({ name: "builder-test", version: "1.0.0" });
  const reviewer = new Client({ name: "reviewer-test", version: "1.0.0" });

  try {
    await builder.connect(builderTransport);
    await reviewer.connect(reviewerTransport);

    const builderTools = (await builder.listTools()).tools;
    assert.deepEqual(
      builderTools.map((tool) => tool.name).sort(),
      ["github__delete_issue", "github__fetch_file", "github__get_issue", "github__list_issues", "github__search_issues"],
    );
    const searchTool = builderTools.find((tool) => tool.name === "github__search_issues");
    assert.deepEqual(searchTool?.inputSchema, {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    });
    assert.equal(searchTool?.annotations?.readOnlyHint, true);

    const reviewerTools = (await reviewer.listTools()).tools;
    assert.deepEqual(
      reviewerTools.map((tool) => tool.name).sort(),
      ["github__fetch_file", "github__get_issue", "github__list_issues", "github__search_issues"],
    );

    const result = await reviewer.callTool({
      name: "github__search_issues",
      arguments: { query: "NocoBase" },
    });
    assert.notEqual(result.isError, true);
    const file = await reviewer.callTool({
      name: "github__fetch_file",
      arguments: { path: "src/index.ts" },
    });
    assert.notEqual(file.isError, true);
    assert.deepEqual(upstream.calls, ["search_issues", "fetch_file"]);
    await assert.rejects(
      () => reviewer.callTool({ name: "github__delete_issue", arguments: { issue: 1 } }),
      /not available in this MCP gateway profile/,
    );
  } finally {
    await builder.close().catch(() => undefined);
    await reviewer.close().catch(() => undefined);
    await gateway.close();
    await close(app);
    await close(upstream.server);
  }
});
