#!/usr/bin/env node
/**
 * NocoBase harness MCP server (stdio).
 * Self-contained port of the legacy root harness: exposes the NocoBase health,
 * API request and E2E scenario tools without any external service dependency.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { pathToFileURL } from "node:url";
import { z } from "zod";

function cleanPath(value, fallback = "/main") {
  const raw = String(value || fallback).trim();
  if (!raw || raw === "/") return "";
  return `/${raw.replace(/^\/+/, "").replace(/\/+$/, "")}`;
}

function loadConfig(env = process.env) {
  const nocobaseUrl = String(env.NOCOBASE_URL || "https://nocobase-git-hooks.kompaszbiorek.pl").replace(/\/+$/, "");
  const basePath = cleanPath(env.NOCOBASE_BASE_PATH, "/main");
  return {
    nocobaseUrl,
    basePath,
    apiBaseUrl: `${nocobaseUrl}${basePath}/api`,
    apiKey: env.NOCOBASE_API_KEY || env.NB_STUDIO_API_KEY || "",
    username: env.NOCOBASE_USERNAME || "",
    password: env.NOCOBASE_PASSWORD || "",
    timeoutMs: Number(env.NOCOBASE_TIMEOUT_MS || env.HARNESS_TIMEOUT_MS || 10000),
  };
}

class NocoBaseClient {
  constructor(config) {
    this.config = config;
    this.token = "";
  }

  async signIn() {
    const url = `${this.config.apiBaseUrl}/auth:signIn`;
    const response = await fetch(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ username: this.config.username, password: this.config.password }),
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = text;
    }
    if (!response.ok) {
      throw new Error(`NocoBase sign-in failed (${response.status}): ${typeof payload === "string" ? payload : JSON.stringify(payload)}`);
    }
    const token = payload?.data?.token || payload?.token;
    if (!token) throw new Error("NocoBase sign-in response did not include a token");
    this.token = token;
    return token;
  }

  async request({ method = "GET", path, body }) {
    const cleaned = String(path || "").replace(/^\/+/, "").replace(/^api\//, "");
    const url = `${this.config.apiBaseUrl}/${cleaned}`;
    try {
      const headers = { Accept: "application/json" };
      if (this.config.apiKey) {
        headers["X-API-Key"] = this.config.apiKey;
      } else if (!this.token && this.config.username && this.config.password) {
        await this.signIn();
      }
      if (!this.config.apiKey && this.token) headers.Authorization = `Bearer ${this.token}`;
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      const text = await response.text();
      let data;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (response.ok) return { ok: true, status: response.status, url, data };
      return {
        ok: false,
        status: response.status,
        url,
        error: typeof data === "string" ? data : JSON.stringify(data),
      };
    } catch (error) {
      const message = error?.name === "TimeoutError" || error?.name === "AbortError"
        ? `Request timed out after ${this.config.timeoutMs}ms`
        : String(error?.message || error);
      return { ok: false, status: 0, url, error: message };
    }
  }

  async health() {
    return this.request({ method: "GET", path: "healthz" });
  }
}

function createScenarios(client) {
  async function requestWithAuthExpectation(path) {
    const hasAuthentication = Boolean(
      client.config.apiKey || (client.config.username && client.config.password),
    );
    const response = await client.request({ method: "GET", path });
    if (hasAuthentication) return response;

    const expectedDenial = response.status === 401 || response.status === 403;
    return {
      ...response,
      ok: expectedDenial,
      expectedDenial,
      error: expectedDenial
        ? undefined
        : response.ok
          ? "Expected an unauthenticated request to be rejected with HTTP 401 or 403."
          : response.error,
    };
  }

  const scenarios = new Map([
    [
      "health",
      {
        description: "GET /api/healthz and verify the NocoBase application responds.",
        run: async () => [{ name: "GET /api/healthz", response: await client.health() }],
      },
    ],
    [
      "api-document",
      {
        description: "GET /api/swagger with configured credentials, or verify HTTP 401/403 when no authentication is configured.",
        run: async () => [{
          name: "GET /api/swagger",
          response: await requestWithAuthExpectation("swagger"),
        }],
      },
    ],
    [
      "users",
      {
        description: "GET /api/users?page=999999&pageSize=1 with configured credentials, or verify HTTP 401/403 when no authentication is configured.",
        run: async () => [
          {
            name: "GET /api/users?page=999999&pageSize=1",
            response: await requestWithAuthExpectation("users?page=999999&pageSize=1"),
          },
        ],
      },
    ],
  ]);

  function toStep(step) {
    const response = step.response;
    const expectedDenial = response?.expectedDenial === true &&
      (response.status === 401 || response.status === 403);
    const ok = Boolean(response?.ok) || expectedDenial;
    return {
      name: step.name,
      ok,
      status: response?.status ?? 0,
      ...(expectedDenial ? { expectedDenial: true } : {}),
      ...(ok ? {} : { detail: response?.error ?? "Request failed" }),
    };
  }

  return {
    listScenarios() {
      return [...scenarios.entries()].map(([name, scenario]) => ({ name, description: scenario.description }));
    },
    async runScenario(name) {
      const startedAt = Date.now();
      const scenario = scenarios.get(name);
      if (!scenario) {
        return {
          name,
          ok: false,
          durationMs: Date.now() - startedAt,
          steps: [
            {
              name: "scenario lookup",
              ok: false,
              status: 404,
              detail: `Unknown scenario: ${name}`,
            },
          ],
        };
      }
      const steps = (await scenario.run()).map(toStep);
      return {
        name,
        ok: steps.every((step) => step.ok),
        skipped: steps.length > 0 && steps.every((step) => step.skipped === true),
        durationMs: Date.now() - startedAt,
        steps,
      };
    },
    async runAllScenarios() {
      const results = [];
      for (const name of scenarios.keys()) {
        results.push(await this.runScenario(name));
      }
      return results;
    },
  };
}

function createHarnessServer(env = process.env) {
  const config = loadConfig(env);
  const client = new NocoBaseClient(config);
  const scenarios = createScenarios(client);
  const server = new McpServer({ name: "nocobase-harness", version: "0.1.0" });

  const asText = (value) => ({
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  });

  server.registerTool(
    "nocobase_health",
    {
      description: "Check the NocoBase application healthz endpoint and its reported base path.",
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async () => asText(await client.health()),
  );

  server.registerTool(
    "nocobase_request",
    {
      description: "Send an authenticated request to the NocoBase API. path is relative to <basePath>/api.",
      inputSchema: {
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
        path: z.string().min(1).describe("For example: collections:list?pageSize=10"),
        body: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ method = "GET", path, body }) => asText(await client.request({ method, path, body })),
  );

  server.registerTool(
    "list_e2e_scenarios",
    {
      description: "List the E2E scenarios available in this harness.",
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => asText(scenarios.listScenarios()),
  );

  server.registerTool(
    "run_e2e_scenario",
    {
      description: "Run one E2E scenario against NocoBase and return every step result.",
      inputSchema: {
        name: z.string().min(1).describe("Use list_e2e_scenarios to discover names."),
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ name }) => asText(await scenarios.runScenario(name)),
  );

  server.registerTool(
    "run_all_e2e_scenarios",
    {
      description: "Run all registered E2E scenarios against NocoBase.",
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async () => asText(await scenarios.runAllScenarios()),
  );

  return { server, config, client, scenarios };
}

async function main() {
  const { server, config } = createHarnessServer(process.env);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`nocobase-harness stdio ready (${config.apiBaseUrl})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error?.stack || String(error));
    process.exit(1);
  });
}

export { NocoBaseClient, cleanPath, createHarnessServer, createScenarios, loadConfig };
