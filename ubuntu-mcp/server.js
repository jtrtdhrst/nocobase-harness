const sdkPath = "C:/Users/milos/AppData/Roaming/npm/node_modules/@modelcontextprotocol/sdk";
const { Server } = require(sdkPath + "/dist/cjs/server/index.js");
const { StdioServerTransport } = require(sdkPath + "/dist/cjs/server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require(sdkPath + "/dist/cjs/types.js");
const { execFile } = require("child_process");

const server = new Server({ name: "ubuntu-root-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "run_command",
      title: "Run shell command as root",
      description: "Execute a shell command as root on Ubuntu (via WSL) and return stdout, stderr, exit code.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute" },
          timeout: { type: "number", description: "Timeout in ms (default 30000)" }
        },
        required: ["command"]
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true
      },
      _meta: {
        securitySchemes: [{ type: "oauth2", scopes: [] }]
      }
    }
  ]
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== "run_command") {
    throw new Error("Unknown tool");
  }
  const { command, timeout } = request.params.arguments || {};
  return await new Promise((resolve) => {
    execFile("wsl.exe", ["-u", "root", "-e", "bash", "-c", command], { timeout: timeout || 30000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        content: [
          { type: "text", text: JSON.stringify({ stdout, stderr, exitCode: error ? (error.code || 1) : 0, signal: error ? error.signal : null }, null, 2) }
        ]
      });
    });
  });
});

const transport = new StdioServerTransport();
server.connect(transport).then(() => {
  process.stderr.write("ubuntu-root-mcp started\n");
}).catch((e) => {
  process.stderr.write("start error: " + e + "\n");
  process.exit(1);
});