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

function validateDocsArgs(input) {
  const args = input === undefined ? {} : input;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { error: "command must be an array of strings" };
  }
  if (Object.keys(args).some((key) => key !== "command")) {
    return { error: "only command is supported" };
  }
  const command = args.command === undefined ? [] : args.command;
  if (!Array.isArray(command)) return { error: "command must be an array of strings" };
  if (command.length > MAX_ARGS) {
    return { error: "command may contain at most " + MAX_ARGS + " values" };
  }
  if (command.some((arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > MAX_ARG_LENGTH)) {
    return { error: "every command value must be a string of at most " + MAX_ARG_LENGTH + " characters without NUL bytes" };
  }
  return { command };
}

function runNbStudio(execFileImpl, executable, args, timeout) {
  return new Promise((resolve) => {
    try {
      execFileImpl(
        executable.file,
        [...executable.prefixArgs, ...args],
        { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: "buffer" },
        (error, stdout, stderr) => {
          const result = {
            stdout: decodeProcessOutput(stdout),
            stderr: decodeProcessOutput(stderr),
            exitCode: error ? normalizeExitCode(error) : 0,
            signal: error?.signal || null,
          };
          if (error && !result.stderr) {
            result.stderr = error instanceof Error ? error.message : String(error);
          }
          resolve(textResult(result));
        },
      );
    } catch (error) {
      resolve(textResult({
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: 1,
        signal: null,
      }));
    }
  });
}

function hasUtf16LePattern(bytes) {
  if (bytes.length < 4 || bytes.length % 2 !== 0) return false;

  const pairs = bytes.length / 2;
  let zeroLowBytes = 0;
  let zeroHighBytes = 0;
  for (let index = 0; index < bytes.length; index += 2) {
    if (bytes[index] === 0) zeroLowBytes += 1;
    if (bytes[index + 1] === 0) zeroHighBytes += 1;
  }
  return zeroHighBytes >= Math.ceil(pairs * 0.6) && zeroHighBytes > zeroLowBytes * 2;
}

function decodeProcessOutput(value) {
  let bytes;
  if (typeof value === "string") {
    if (!value.includes("\0")) return value;
    bytes = Buffer.from(value, "latin1");
  } else if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    bytes = Buffer.from(value);
  } else {
    return "";
  }

  if (bytes.length === 0) return "";
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString("utf16le");
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = Buffer.from(bytes.subarray(2));
    return body.length % 2 === 0 ? body.swap16().toString("utf16le") : bytes.toString("utf8");
  }
  if (hasUtf16LePattern(bytes)) return bytes.toString("utf16le");
  return bytes.toString("utf8");
}

function normalizeExitCode(error) {
  const code = error?.code;
  return Number.isInteger(code) && code >= 0 && code <= 255 ? code : 1;
}

function textResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function createServer({ execFileImpl = execFile, platform = process.platform, env = process.env } = {}) {
  const server = new Server({ name: "nocobase-studio-mcp", version: "1.2.0" }, { capabilities: { tools: {} } });
  const executable = resolveExecutable(platform, env);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "docs",
        title: "Read nb-studio command docs",
        description: "Read the command reference published by the connected NocoBase Studio. Pass command tokens after docs, for example [\"issue\",\"get\"], or omit command for the CLI overview. This tool is read-only and returns JSON including API method, path, and required action when published.",
        inputSchema: { type: "object", properties: { command: { type: "array", items: { type: "string" }, description: "Tokens after nb-studio docs, e.g. [\"issue\",\"get\"]" } }, required: [], additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        _meta: { securitySchemes: [{ type: "oauth2", scopes: [] }] },
      },
      {
        name: "run",
        title: "Run nb-studio command",
        description: "Run an nb-studio CLI command against NocoBase Studio and return stdout, stderr, exit code, and signal. Pass arguments as an array, e.g. [\"whoami\",\"--json\"]. Read unfamiliar syntax with docs first; this tool also accepts write commands. Add --json when supported for structured results.",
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
    if (request.params.name === "docs") {
      const parsed = validateDocsArgs(request.params.arguments);
      if (parsed.error) return textResult({ stdout: "", stderr: parsed.error, exitCode: 2, signal: null });
      return runNbStudio(execFileImpl, executable, ["docs", ...parsed.command, "--json"], DEFAULT_TIMEOUT_MS);
    }
    if (request.params.name !== "run") throw new Error("Unknown tool");
    const parsed = validateCallArgs(request.params.arguments);
    if (parsed.error) return textResult({ stdout: "", stderr: parsed.error, exitCode: 2, signal: null });

    return runNbStudio(execFileImpl, executable, parsed.args, parsed.timeout);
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

module.exports = { createServer, decodeProcessOutput, normalizeExitCode, resolveExecutable, validateCallArgs, validateDocsArgs };
