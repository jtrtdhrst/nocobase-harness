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

function parseToolJson(result: unknown): unknown {
  const content = (result as { content?: unknown }).content;
  assert.ok(Array.isArray(content), "expected MCP content array");
  const entry = content.find(
    (item: unknown) =>
      item && typeof item === "object" && (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string",
  ) as { text: string } | undefined;
  assert.ok(entry?.text, "expected JSON text result");
  return JSON.parse(entry.text) as unknown;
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

test("MCP transport covers every tool action and labels the write-capable request", async () => {
  const requests: Array<{ url: string; method: string; body?: string }> = [];
  const clientImpl = new NocoBaseClient(config, (async (input, init) => {
    requests.push({ url: String(input), method: init?.method ?? "GET", body: init?.body as string | undefined });
    return new Response(JSON.stringify({ method: init?.method ?? "GET", ok: true }), { status: 200 });
  }) as typeof globalThis.fetch);
  const server = createMcpServer(config, clientImpl);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "unit-client", version: "1.0.0" });
  await client.connect(clientTransport);

  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      "list_e2e_scenarios",
      "nocobase_health",
      "nocobase_request",
      "run_all_e2e_scenarios",
      "run_e2e_scenario",
    ]);

    const requestTool = tools.find((tool) => tool.name === "nocobase_request");
    assert.equal(requestTool?.annotations?.readOnlyHint, false);
    assert.equal(requestTool?.annotations?.destructiveHint, true);
    assert.equal(requestTool?.annotations?.idempotentHint, false);
    assert.equal(requestTool?.annotations?.openWorldHint, true);

    const health = parseToolJson(await client.callTool({ name: "nocobase_health", arguments: {} })) as {
      ok?: boolean;
      status?: number;
    };
    assert.equal(health.ok, true);
    assert.equal(health.status, 200);

    const listed = parseToolJson(await client.callTool({ name: "list_e2e_scenarios", arguments: {} })) as Array<{
      name: string;
    }>;
    assert.deepEqual(listed.map((scenario) => scenario.name), ["health", "api-document", "users"]);

    const defaultRequest = parseToolJson(
      await client.callTool({ name: "nocobase_request", arguments: { path: "healthz" } }),
    ) as { ok?: boolean; status?: number };
    assert.equal(defaultRequest.ok, true);
    assert.equal(defaultRequest.status, 200);

    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const body = { source: "mcp-action-test", method };
      const result = parseToolJson(
        await client.callTool({ name: "nocobase_request", arguments: { method, path: "e2e-echo", body } }),
      ) as { ok?: boolean; status?: number };
      assert.equal(result.ok, true, `${method} request should succeed`);
      assert.equal(result.status, 200, `${method} request should return 200`);
      assert.equal(requests.at(-1)?.method, method);
      assert.deepEqual(JSON.parse(requests.at(-1)?.body ?? "{}"), body);
    }

    for (const name of listed.map((scenario) => scenario.name)) {
      const result = parseToolJson(
        await client.callTool({ name: "run_e2e_scenario", arguments: { name } }),
      ) as { name?: string; ok?: boolean; steps?: Array<{ ok?: boolean }> };
      assert.equal(result.name, name);
      assert.equal(result.ok, true);
      assert.ok(result.steps?.length);
      assert.ok(result.steps?.every((step) => step.ok === true));
    }

    const all = parseToolJson(await client.callTool({ name: "run_all_e2e_scenarios", arguments: {} })) as Array<{
      name?: string;
      ok?: boolean;
    }>;
    assert.deepEqual(all.map((scenario) => scenario.name), listed.map((scenario) => scenario.name));
    assert.ok(all.every((scenario) => scenario.ok === true));
  } finally {
    await client.close();
    await server.close();
  }
});
