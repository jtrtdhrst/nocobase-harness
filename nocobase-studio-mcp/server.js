const sdkPath = "C:/Users/milos/AppData/Roaming/npm/node_modules/@modelcontextprotocol/sdk";
const { Server } = require(sdkPath + "/dist/cjs/server/index.js");
const { StdioServerTransport } = require(sdkPath + "/dist/cjs/server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require(sdkPath + "/dist/cjs/types.js");
const { execFile } = require("child_process");

const NB_STUDIO = "/home/milos/.local/bin/nb-studio";

const server = new Server({ name: "nocobase-studio-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "run",
      title: "Run nb-studio command",
      description: "Run an nb-studio CLI command against NocoBase Studio and return stdout/stderr/exit code. Pass args as an array, e.g. [\"whoami\",\"--json\"].",
      inputSchema: {
        type: "object",
        properties: {
          args: { type: "array", items: { type: "string" }, description: "Arguments to nb-studio" },
          timeout: { type: "number", description: "Timeout in ms (default 60000)" }
        },
        required: ["args"]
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
  if (request.params.name !== "run") throw new Error("Unknown tool");
  const { args, timeout } = request.params.arguments || {};
  const argv = ["-u", "milos", "--", NB_STUDIO].concat(Array.isArray(args) ? args : []);
  return await new Promise((resolve) => {
    execFile("wsl.exe", argv, { timeout: timeout || 60000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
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
  process.stderr.write("nocobase-studio-mcp started\n");
}).catch((e) => {
  process.stderr.write("start error: " + e + "\n");
  process.exit(1);
});