import assert from "node:assert/strict";
import { type AddressInfo } from "node:net";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.js";
import { createHttpServer } from "../src/http.js";

async function listen(
  token = "e2e-secret",
  env: NodeJS.ProcessEnv = {},
): Promise<{ server: ReturnType<typeof createHttpServer>; baseUrl: string }> {
  const server = createHttpServer(loadConfig({ ...env, HARNESS_TOKEN: token }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

function close(server: ReturnType<typeof createHttpServer>): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("HTTP transport keeps health public, protects MCP and returns 400 for malformed JSON", async () => {
  const { server, baseUrl } = await listen();
  try {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    const healthBody = await health.json() as { ok?: boolean };
    assert.equal(healthBody.ok, true);

    const missingToken = await fetch(`${baseUrl}/mcp`, { method: "POST" });
    assert.equal(missingToken.status, 401);
    assert.deepEqual(await missingToken.json(), { error: "Missing or invalid bearer token" });

    const invalidToken = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong" },
    });
    assert.equal(invalidToken.status, 401);

    const malformedJson = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer e2e-secret", "Content-Type": "application/json" },
      body: "not-json",
    });
    assert.equal(malformedJson.status, 400);
    assert.deepEqual(await malformedJson.json(), { error: "Invalid JSON request body" });

    const missingRoute = await fetch(`${baseUrl}/missing`, {
      headers: { Authorization: "Bearer e2e-secret" },
    });
    assert.equal(missingRoute.status, 404);
  } finally {
    await close(server);
  }
});

test("HTTP transport exposes the deployed commit on healthz for live deploy verification", async () => {
  const { server, baseUrl } = await listen("e2e-secret", { SOURCE_COMMIT: "abc123def456" });
  try {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), {
      ok: true,
      service: "nocobase-harness",
      transport: "http",
      commit: "abc123def456",
    });
  } finally {
    await close(server);
  }

  const withoutCommit = await listen();
  try {
    const health = await fetch(`${withoutCommit.baseUrl}/healthz`);
    assert.equal(health.status, 200);
    const body = await health.json() as { commit?: unknown };
    assert.equal(body.commit, null);
  } finally {
    await close(withoutCommit.server);
  }
});

test("HTTP transport rejects a stale MCP session after the client closes it", async () => {
  const { server, baseUrl } = await listen();
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: "Bearer e2e-secret" } },
  });
  const client = new Client({ name: "http-session-test", version: "1.0.0" });

  try {
    await client.connect(transport);
    const sessionId = transport.sessionId;
    assert.ok(sessionId, "initialize should create an MCP session");
    await transport.terminateSession();
    await client.close();

    const staleSession = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer e2e-secret",
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(staleSession.status, 404);
    assert.deepEqual(await staleSession.json(), { error: "Unknown MCP session" });
  } finally {
    await client.close();
    await close(server);
  }
});
