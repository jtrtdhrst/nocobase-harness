import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createHttpServer } from "./http.js";
import { createMcpServer } from "./server.js";
import { loadMcpGatewayConfig, McpGateway } from "./mcp-gateway.js";

const config = loadConfig();

if (config.transport === "stdio") {
  await createMcpServer(config).connect(new StdioServerTransport());
} else {
  const gatewayConfig = loadMcpGatewayConfig();
  const gateway = gatewayConfig ? new McpGateway(gatewayConfig) : undefined;
  await gateway?.connect();
  const server = createHttpServer(config, gateway);
  server.listen(config.port, "0.0.0.0", () => {
    console.log("nocobase-harness MCP listening on http://0.0.0.0:" + config.port + config.mcpPath);
    if (gateway) console.log("MCP gateway listening on http://0.0.0.0:" + config.port + gateway.path);
  });
  const shutdown = () =>
    server.close(() => {
      void Promise.resolve(gateway?.close()).finally(() => process.exit(0));
    });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}