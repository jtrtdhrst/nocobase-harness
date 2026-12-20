import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { HarnessConfig } from "./config.js";
import { NocoBaseClient, type NocoBaseMethod } from "./nocobase.js";
import { listScenarios, runAllScenarios, runScenario } from "./scenarios.js";

function asText(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export function createMcpServer(
  config: HarnessConfig,
  client: NocoBaseClient = new NocoBaseClient(config),
): McpServer {
  const server = new McpServer({ name: "legal-ai-first-harness", version: "0.1.0" });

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
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ method, path, body }) =>
      asText(await client.request({ method: method as NocoBaseMethod, path, body })),
  );

  server.registerTool(
    "list_e2e_scenarios",
    {
      description: "List the E2E scenarios available in this harness.",
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => asText(listScenarios()),
  );

  server.registerTool(
    "run_e2e_scenario",
    {
      description: "Run one E2E scenario against NocoBase and return every step result.",
      inputSchema: { name: z.string().min(1).describe("Use list_e2e_scenarios to discover names.") },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ name }) => asText(await runScenario(name, { client, config })),
  );

  server.registerTool(
    "run_all_e2e_scenarios",
    {
      description: "Run all registered E2E scenarios against NocoBase.",
      inputSchema: {},
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async () => asText(await runAllScenarios({ client, config })),
  );

  return server;
}
