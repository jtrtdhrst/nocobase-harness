import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createHttpServer } from "./http.js";
import { createMcpServer } from "./server.js";

const config = loadConfig();

if (config.transport === "stdio") {
  await createMcpServer(config).connect(new StdioServerTransport());
} else {
  const server = createHttpServer(config);
  server.listen(config.port, "0.0.0.0", () => {
    console.log(`Legal AI First harness MCP listening on http://0.0.0.0:${config.port}${config.mcpPath}`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
