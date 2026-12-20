import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.js";
import { NocoBaseClient } from "../src/nocobase.js";
import { failedScenarioNames, runScenario } from "../src/scenarios.js";
import { createMcpServer } from "../src/server.js";

const config = loadConfig({ NOCOBASE_URL: "http://127.0.0.1:13000", NOCOBASE_BASE_PATH: "/main/" });

function fakeFetch(status: number, body: unknown): typeof globalThis.fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as typeof globalThis.fetch;
}

test("config normalizes the base path and HTTP settings", () => {
  assert.equal(config.basePath, "/main");
  assert.equal(config.mcpPath, "/mcp");
  assert.equal(config.port, 3000);
  assert.equal(config.transport, "http");
  assert.equal(loadConfig({ MCP_TRANSPORT: "stdio", HARNESS_PORT: "4321" }).transport, "stdio");
  assert.equal(loadConfig({ MCP_TRANSPORT: "stdio", HARNESS_PORT: "4321" }).port, 4321);
});

test("NocoBaseClient returns a structured failure instead of throwing", async () => {
  const client = new NocoBaseClient(config, fakeFetch(500, { error: "down" }));
  const result = await client.health();
  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.match(result.error ?? "", /down/);
});

test("scenario marks an unknown name as failed", async () => {
  const result = await runScenario("missing", {
    config,
    client: new NocoBaseClient(config, fakeFetch(200, {})),
  });
  assert.equal(result.ok, false);
  assert.match(result.steps[0].detail ?? "", /Unknown scenario/);
});

test("NocoBase v3 users scenario uses the current route and skips user rows", async () => {
  let requestedUrl = "";
  const client = new NocoBaseClient(config, (async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ data: [], meta: { page: 999999, pageSize: 1, total: 0 } }), { status: 200 });
  }) as typeof globalThis.fetch);
  const result = await runScenario("users", { config, client });

  assert.equal(result.ok, true);
  assert.equal(requestedUrl, "http://127.0.0.1:13000/main/api/users?page=999999&pageSize=1");
  assert.equal((await runScenario("collections", { config, client })).ok, false);
});

test("full E2E validation fails when any scenario or step fails", () => {
  assert.deepEqual(
    failedScenarioNames([
      { name: "health", ok: true, steps: [{ name: "healthz", ok: true, status: 200 }] },
      { name: "collections", ok: false, steps: [{ name: "collections", ok: false, status: 403 }] },
    ]),
    ["collections"],
  );
  assert.deepEqual(failedScenarioNames([{ name: "empty", ok: true, steps: [] }]), ["empty"]);
  assert.deepEqual(failedScenarioNames([]), ["no scenario results"]);
});

test("all five MCP tools work over an in-memory transport", async () => {
  const server = createMcpServer(config, new NocoBaseClient(config, fakeFetch(200, { ok: true })));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "unit-client", version: "1.0.0" });
  await client.connect(clientTransport);

  const decode = (value: unknown) => {
    const result = value as { content?: unknown };
    const content = result.content as Array<{ type?: string; text?: string }> | undefined;
    const text = content?.find((entry) => entry.type === "text")?.text;
    assert.ok(text, "MCP tool should return JSON text");
    return JSON.parse(text);
  };

  try {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        "list_e2e_scenarios",
        "nocobase_health",
        "nocobase_request",
        "run_all_e2e_scenarios",
        "run_e2e_scenario",
      ],
    );

    const scenarios = decode(await client.callTool({ name: "list_e2e_scenarios", arguments: {} }));
    assert.deepEqual(scenarios.map((scenario: { name: string }) => scenario.name), ["health", "api-document", "users"]);

    const health = decode(await client.callTool({ name: "nocobase_health", arguments: {} }));
    assert.equal(health.ok, true);
    assert.equal(health.status, 200);

    const request = decode(
      await client.callTool({ name: "nocobase_request", arguments: { method: "GET", path: "healthz" } }),
    );
    assert.equal(request.ok, true);
    assert.equal(request.status, 200);

    const one = decode(await client.callTool({ name: "run_e2e_scenario", arguments: { name: "health" } }));
    assert.equal(one.ok, true);
    assert.deepEqual(one.steps.map((entry: { name: string }) => entry.name), ["GET /api/healthz"]);

    const all = decode(await client.callTool({ name: "run_all_e2e_scenarios", arguments: {} }));
    assert.deepEqual(all.map((scenario: { name: string }) => scenario.name), ["health", "api-document", "users"]);
    assert.ok(all.every((scenario: { ok: boolean; steps: Array<{ ok: boolean }> }) =>
      scenario.ok && scenario.steps.every((entry) => entry.ok),
    ));
  } finally {
    await client.close();
    await server.close();
  }
});
