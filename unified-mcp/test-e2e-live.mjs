import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const directory = path.dirname(fileURLToPath(import.meta.url));
const e2eScript = path.join(directory, "e2e-live.js");
const expectedTokens = {
  coolify: { id: "coolify-test-client", secret: "coolify-test-secret" },
  nocobase: { id: "nocobase-test-client", secret: "nocobase-test-secret" },
};
const scenarioNames = ["health", "api-document", "users"];

function toolNames(profile) {
  const names = profile === "coolify"
    ? [
        "coolify__get_mcp_version",
        "coolify__get_version",
        "coolify__get_infrastructure_overview",
        "coolify__find_issues",
        "coolify__list_applications",
      ]
    : [
        "nocobase__issue_status_list",
        "nocobase__run",
        "nocobase__studio_overview",
        "harness__list_e2e_scenarios",
        "harness__run_all_e2e_scenarios",
      ];
  const prefix = profile === "coolify" ? "coolify__mock_tool_" : "nocobase__mock_tool_";
  while (names.length < (profile === "coolify" ? 46 : 34)) {
    names.push(`${prefix}${names.length}`);
  }
  return names.map((name) => ({ name, inputSchema: { type: "object", properties: {} } }));
}

function mcpResult(id, value) {
  return {
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] },
  };
}

function toolText(profile, name) {
  if (name === "coolify__get_mcp_version") return "Coolify MCP 3.10.2";
  if (name === "run" || name === "nocobase.run") {
    return JSON.stringify({ exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" });
  }
  if (name === "harness__list_e2e_scenarios") {
    return JSON.stringify(scenarioNames.map((name) => ({ name, description: `GET /${name}` })));
  }
  if (name === "harness__run_all_e2e_scenarios") {
    return JSON.stringify(scenarioNames.map((name) => ({
      name,
      ok: true,
      steps: [{ name: `GET /${name}`, ok: true, status: 200 }],
    })));
  }
  return profile === "nocobase" ? "NocoBase probe passed" : "Coolify probe passed";
}

async function startMock() {
  const seenProfiles = new Set();
  const server = createServer(async (request, response) => {
    const host = String(request.headers.host || "").toLowerCase();
    const requestPath = String(request.url || "");
    const profile = host.startsWith("coolify-mcp.") || requestPath.startsWith("/coolify/") ? "coolify" : "nocobase";
    const expected = expectedTokens[profile];
    if (
      request.headers["cf-access-client-id"] !== expected.id ||
      request.headers["cf-access-client-secret"] !== expected.secret
    ) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "wrong per-endpoint Cloudflare token" }));
      return;
    }
    seenProfiles.add(profile);
    if (request.url.endsWith("/healthz")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        ok: true,
        service: "unified-mcp",
        transport: "http",
        commit: "mock-commit",
        profile,
        tools: profile === "coolify" ? 46 : 34,
        upstreams: (profile === "coolify" ? ["coolify"] : ["nocobase", "harness"])
          .map((name) => ({ name, connected: true })),
      }));
      return;
    }
    if (request.method === "DELETE") {
      response.writeHead(200);
      response.end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = body ? JSON.parse(body) : {};
    if (payload.method === "notifications/initialized") {
      response.writeHead(202);
      response.end();
      return;
    }
    let result;
    if (payload.method === "initialize") {
      result = { jsonrpc: "2.0", id: payload.id, result: { serverInfo: { name: "unified-mcp" } } };
    } else if (payload.method === "tools/list") {
      result = { jsonrpc: "2.0", id: payload.id, result: { tools: toolNames(profile) } };
    } else if (payload.method === "tools/call") {
      const name = payload.params?.name;
      result = mcpResult(payload.id, toolText(profile, name));
    } else {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: `unexpected method ${payload.method}` }));
      return;
    }
    response.writeHead(200, {
      "content-type": "application/json",
      "mcp-session-id": `mock-${profile}-session`,
    });
    response.end(JSON.stringify(result));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    server,
    port: address.port,
    seenProfiles,
  };
}

test("live E2E routes separate Cloudflare tokens and runs every read-only harness scenario", async (t) => {
  const mock = await startMock();
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const env = {
    ...process.env,
    COOLIFY_MCP_E2E_URL: `http://127.0.0.1:${mock.port}/coolify/mcp`,
    NOCOBASE_MCP_E2E_URL: `http://127.0.0.1:${mock.port}/nocobase/mcp`,
    COOLIFY_MCP_CF_ACCESS_CLIENT_ID: expectedTokens.coolify.id,
    COOLIFY_MCP_CF_ACCESS_CLIENT_SECRET: expectedTokens.coolify.secret,
    NOCOBASE_MCP_CF_ACCESS_CLIENT_ID: expectedTokens.nocobase.id,
    NOCOBASE_MCP_CF_ACCESS_CLIENT_SECRET: expectedTokens.nocobase.secret,
    E2E_REQUIRE_LIVE: "0",
    E2E_EXPECT_COMMIT: "",
    E2E_PROBE_ATTEMPTS: "1",
  };
  const child = spawn(process.execPath, [e2eScript], {
    cwd: directory,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { output += chunk; });
  }
  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(exitCode, 0, output);
  assert.match(output, /profile coolify: 46 tools/);
  assert.match(output, /profile nocobase: 34 tools/);
  assert.match(output, /3 read-only harness scenarios passed/);
  assert.deepEqual([...mock.seenProfiles].sort(), ["coolify", "nocobase"]);
});
