const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { execFile } = require("node:child_process");

const DEFAULT_NB_STUDIO_PATH = "/home/milos/.local/bin/nb-studio";
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_ARGS = 128;
const MAX_ARG_LENGTH = 8_192;

function resolveExecutable(platform, env) {
  const nbStudioPath = env.NB_STUDIO_WSL_PATH || env.NB_STUDIO_BIN || DEFAULT_NB_STUDIO_PATH;
  if (platform === "win32") {
    return {
      file: env.NB_STUDIO_WSL_EXE || "wsl.exe",
      prefixArgs: ["-u", env.NB_STUDIO_WSL_USER || "milos", "--", nbStudioPath],
    };
  }
  return { file: env.NB_STUDIO_BIN || DEFAULT_NB_STUDIO_PATH, prefixArgs: [] };
}

function validateCallArgs(input) {
  if (!input || typeof input !== "object" || !Array.isArray(input.args)) {
    return { error: "args must be an array of strings" };
  }
  if (input.args.length > MAX_ARGS) return { error: `args may contain at most ${MAX_ARGS} values` };
  if (input.args.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > MAX_ARG_LENGTH)) {
    return { error: `every arg must be a string of at most ${MAX_ARG_LENGTH} characters without NUL bytes` };
  }

  const timeout = input.timeout === undefined ? DEFAULT_TIMEOUT_MS : input.timeout;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    return { error: `timeout must be an integer from 1 to ${MAX_TIMEOUT_MS} milliseconds` };
  }
  return { args: input.args, timeout };
}

function textResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function createServer({ execFileImpl = execFile, platform = process.platform, env = process.env } = {}) {
  const server = new Server({ name: "nocobase-studio-mcp", version: "1.1.0" }, { capabilities: { tools: {} } });
  const executable = resolveExecutable(platform, env);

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
            timeout: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_MS, description: "Timeout in ms (default 60000; maximum 300000)" },
          },
          required: ["args"],
          additionalProperties: false,
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: [] }] },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== "run") throw new Error("Unknown tool");
    const parsed = validateCallArgs(request.params.arguments);
    if (parsed.error) return textResult({ stdout: "", stderr: parsed.error, exitCode: 2, signal: null });

    return await new Promise((resolve) => {
      try {
        execFileImpl(
          executable.file,
          [...executable.prefixArgs, ...parsed.args],
          { timeout: parsed.timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
          (error, stdout, stderr) => {
            const result = {
              stdout: typeof stdout === "string" ? stdout : "",
              stderr: typeof stderr === "string" ? stderr : "",
              exitCode: error ? (Number.isInteger(error.code) ? error.code : 1) : 0,
              signal: error?.signal || null,
            };
            if (error && !result.stderr) result.stderr = error.message;
            resolve(textResult(result));
          },
        );
      } catch (error) {
        resolve(
          textResult({
            stdout: "",
            stderr: error instanceof Error ? error.message : String(error),
            exitCode: 1,
            signal: null,
          }),
        );
      }
    });
  });

  return server;
}

async function main() {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  process.stderr.write("nocobase-studio-mcp started\n");
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`start error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}

module.exports = { createServer, resolveExecutable, validateCallArgs };
