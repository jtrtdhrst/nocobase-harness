#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "unified-mcp-test-stdio", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

const tools = [
  {
    name: "run",
    description: "Return the simulated nb-studio command",
    inputSchema: {
      type: "object",
      properties: { args: { type: "array", items: { type: "string" } }, timeout: { type: "integer" } },
      required: ["args"],
    },
  },
  {
    name: "echo",
    description: "Echo the input text",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
  {
    name: "env_check",
    description: "Return the configured upstream environment token",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "studio_overview",
    description: "Return a simulated Studio overview",
    inputSchema: { type: "object", properties: {} },
  },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  if (name === "run") {
    return { content: [{ type: "text", text: `run:${(args.args ?? []).join(" ")}` }] };
  }
  if (name === "echo") {
    return { content: [{ type: "text", text: `echo:${args.text ?? ""}` }] };
  }
  if (name === "env_check") {
    return {
      content: [{ type: "text", text: process.env.TEST_UPSTREAM_TOKEN ?? "missing" }],
    };
  }
  if (name === "studio_overview") {
    return { content: [{ type: "text", text: "studio-overview" }] };
  }
  return { isError: true, content: [{ type: "text", text: `unknown tool: ${name}` }] };
});

await server.connect(new StdioServerTransport());
