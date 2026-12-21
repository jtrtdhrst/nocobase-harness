const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { execFile } = require("node:child_process");

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_COMMAND_LENGTH = 8_192;
const MAX_BUFFER = 1024 * 1024;
const INSPECT_TIMEOUT_MS = 15_000;
const ENV_DIAGNOSTICS_COMMAND = [
  "printf 'USER='; id -un",
  "printf 'UID='; id -u",
  "printf 'WORKING_DIRECTORY='; pwd",
  "printf 'KERNEL='; uname -srmo",
  "printf 'OS='; . /etc/os-release && printf '%s %s\\n' \"$NAME\" \"$VERSION_ID\"",
  "printf 'ROOT_FILESYSTEM='; df -hP / | tail -n 1",
  "if command -v docker >/dev/null 2>&1; then printf 'DOCKER_CLI='; docker --version; if docker info --format 'DOCKER_SERVER={{.ServerVersion}}' 2>/dev/null; then :; else printf 'DOCKER_SERVER=unavailable\\n'; fi; else printf 'DOCKER_CLI=not-installed\\n'; fi",
].join("; ");
const WSL_STARTUP_MAX_ATTEMPTS = 3;
const WSL_STARTUP_RETRY_DELAY_MS = 1_000;
const WSL_STARTUP_FAILURE_PATTERNS = [
  /CreateProcessParseCommon:\d+: getpwnam\(/,
  /CreateProcessParseCommon:\d+: getpwuid\(/,
  /getpwnam\([^)]*\) failed \d+/,
  /getpwuid\([^)]*\) failed \d+/,
  /Wsl\/Service\//,
  /WSL_E_USER_NOT_FOUND/,
];

function isWslStartupFailure(result) {
  if (!result || result.exitCode === 0 || result.timedOut) return false;
  const output = `${result.stderr || ""}\n${result.stdout || ""}`;
  return WSL_STARTUP_FAILURE_PATTERNS.some((pattern) => pattern.test(output));
}

function resolveExecutable(env = process.env) {
  return {
    file: env.UBUNTU_WSL_EXE || "wsl.exe",
    prefixArgs: ["-u", env.UBUNTU_WSL_USER || "root", "-e", "bash", "-c"],
  };
}

function validateCallArgs(input) {
  if (!input || typeof input !== "object" || typeof input.command !== "string") {
    return { error: "command must be a non-empty string" };
  }
  if (Object.keys(input).some((key) => key !== "command" && key !== "timeout")) {
    return { error: "only command and timeout arguments are supported" };
  }
  if (
    input.command.trim().length === 0 ||
    input.command.length > MAX_COMMAND_LENGTH ||
    input.command.includes(String.fromCharCode(0))
  ) {
    return { error: "command must be non-empty, at most 8192 characters, and contain no NUL bytes" };
  }

  const timeout = input.timeout === undefined ? DEFAULT_TIMEOUT_MS : input.timeout;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    return { error: "timeout must be an integer from 1 to 300000 milliseconds" };
  }
  return { command: input.command, timeout };
}

function validateNoArgs(input) {
  if (input === undefined || input === null) return { ok: true };
  if (typeof input !== "object" || Array.isArray(input)) {
    return { error: "inspect_environment does not accept arguments" };
  }
  if (Object.keys(input).length > 0) {
    return { error: "inspect_environment does not accept arguments" };
  }
  return { ok: true };
}

function runCommand(execFileImpl, executable, command, timeout, retryOptions = {}) {
  const maxAttempts = retryOptions.maxAttempts ?? WSL_STARTUP_MAX_ATTEMPTS;
  const retryDelayMs = retryOptions.retryDelayMs ?? WSL_STARTUP_RETRY_DELAY_MS;
  const attempt = (attemptsLeft) => new Promise((resolve) => {
    try {
      execFileImpl(
        executable.file,
        [...executable.prefixArgs, command],
        { timeout, maxBuffer: MAX_BUFFER, windowsHide: true, encoding: "buffer" },
        (error, stdout, stderr) => {
          const timedOut = Boolean(error && isTimedOut(error));
          const result = {
            stdout: decodeProcessOutput(stdout),
            stderr: decodeProcessOutput(stderr),
            exitCode: error ? normalizeExitCode(error) : 0,
            signal: error?.signal || null,
          };
          if (timedOut) {
            result.timedOut = true;
            if (!result.stderr) {
              result.stderr = `Command timed out after ${timeout} ms${error.signal ? ` (${error.signal})` : ""}`;
            }
          }
          if (error && !result.stderr) result.stderr = error instanceof Error ? error.message : String(error);
          if (attemptsLeft > 1 && isWslStartupFailure(result)) {
            setTimeout(() => resolve(attempt(attemptsLeft - 1)), retryDelayMs);
            return;
          }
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
  return attempt(maxAttempts);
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
    if (!value.includes(String.fromCharCode(0))) return value;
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

function isTimedOut(error) {
  return error?.code === "ETIMEDOUT" || (error?.killed === true && Boolean(error?.signal));
}

function normalizeExitCode(error) {
  if (isTimedOut(error)) return 124;
  const code = error?.code;
  return Number.isInteger(code) && code > 0 && code <= 255 ? code : 1;
}

function textResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function createServer({ execFileImpl = execFile, env = process.env, retryDelayMs = WSL_STARTUP_RETRY_DELAY_MS } = {}) {
  const server = new Server({ name: "ubuntu-root-mcp", version: "1.2.0" }, { capabilities: { tools: {} } });
  const executable = resolveExecutable(env);
  const retryOptions = { retryDelayMs };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "inspect_environment",
        title: "Inspect Ubuntu host",
        description: "Run a fixed read-only preflight on the Ubuntu WSL host. Reports user/uid, working directory, OS/kernel, root filesystem space, and Docker CLI/daemon availability. It does not read arbitrary environment variables or file contents.",
        inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        _meta: {
          securitySchemes: [{ type: "oauth2", scopes: [] }],
        },
      },
      {
        name: "run_command",
        title: "Run shell command as root",
        description: "Execute a shell command as root on Ubuntu via WSL and return stdout, stderr, exit code, and signal. Use inspect_environment for a safe host preflight; this tool can modify files, services, and deployments. Quote paths and variable values for bash, and set a timeout appropriate to the command.",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", minLength: 1, maxLength: MAX_COMMAND_LENGTH, description: "Shell command to execute as root on Ubuntu" },
            timeout: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_MS, description: "Timeout in ms (default 30000; maximum 300000)" },
          },
          required: ["command"],
          additionalProperties: false,
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        _meta: {
          securitySchemes: [{ type: "oauth2", scopes: [] }],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name === "inspect_environment") {
      const parsed = validateNoArgs(request.params.arguments);
      if (parsed.error) return textResult({ stdout: "", stderr: parsed.error, exitCode: 2, signal: null });
      return runCommand(execFileImpl, executable, ENV_DIAGNOSTICS_COMMAND, INSPECT_TIMEOUT_MS, retryOptions);
    }
    if (request.params.name !== "run_command") throw new Error("Unknown tool");
    const parsed = validateCallArgs(request.params.arguments);
    if (parsed.error) return textResult({ stdout: "", stderr: parsed.error, exitCode: 2, signal: null });
    return runCommand(execFileImpl, executable, parsed.command, parsed.timeout, retryOptions);
  });

  return server;
}

async function main() {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  process.stderr.write("ubuntu-root-mcp started\n");
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write("start error: " + (error instanceof Error ? error.message : String(error)) + "\n");
    process.exit(1);
  });
}

module.exports = {
  createServer,
  decodeProcessOutput,
  isTimedOut,
  isWslStartupFailure,
  normalizeExitCode,
  resolveExecutable,
  validateCallArgs,
  validateNoArgs,
  ENV_DIAGNOSTICS_COMMAND,
  INSPECT_TIMEOUT_MS,
};
