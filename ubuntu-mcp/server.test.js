const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { createServer, resolveExecutable, validateCallArgs } = require("./server.js");

async function callRun(options, args) {
  const server = createServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "ubuntu-mcp-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await client.callTool({ name: "run_command", arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
}

function parseResult(result) {
  const entry = result.content?.find((item) => item.type === "text");
  assert.ok(entry?.text, "expected JSON text result");
  return JSON.parse(entry.text);
}

test("runs the command as root through WSL and preserves UTF-8 output", async () => {
  let invocation;
  const result = await callRun(
    {
      env: { UBUNTU_WSL_EXE: "wsl-test.exe", UBUNTU_WSL_USER: "root" },
      execFileImpl: (file, args, options, callback) => {
        invocation = { file, args, options };
        callback(null, Buffer.from("ok: żółć", "utf8"), Buffer.alloc(0));
      },
    },
    { command: "printf 'ok: żółć'", timeout: 5000 },
  );

  assert.equal(invocation.file, "wsl-test.exe");
  assert.deepEqual(invocation.args, ["-u", "root", "-e", "bash", "-c", "printf 'ok: żółć'"]);
  assert.equal(invocation.options.timeout, 5000);
  assert.equal(invocation.options.encoding, "buffer");
  assert.deepEqual(parseResult(result), { stdout: "ok: żółć", stderr: "", exitCode: 0, signal: null });
});

test("decodes WSL UTF-16 diagnostics and normalizes unsigned exit codes", async () => {
  const diagnostic = "Próba połączenia nie powiodła się. Kod błędu: Wsl/Service/0x8007274c.";
  const result = await callRun(
    {
      execFileImpl: (_file, _args, options, callback) => {
        assert.equal(options.encoding, "buffer");
        const error = new Error("WSL service unavailable");
        error.code = 0xffff_ffff;
        callback(error, Buffer.from(diagnostic, "utf16le"), Buffer.alloc(0));
      },
    },
    { command: "whoami" },
  );

  assert.deepEqual(parseResult(result), {
    stdout: diagnostic,
    stderr: "WSL service unavailable",
    exitCode: 1,
    signal: null,
  });
});

test("preserves shell exit codes, partial output and timeout signals", async () => {
  const result = await callRun(
    {
      execFileImpl: (_file, _args, _options, callback) => {
        const error = new Error("command timed out");
        error.code = 7;
        error.signal = "SIGTERM";
        callback(error, Buffer.from("partial stdout", "utf8"), Buffer.from("partial stderr", "utf8"));
      },
    },
    { command: "sleep 10", timeout: 100 },
  );

  assert.deepEqual(parseResult(result), {
    stdout: "partial stdout",
    stderr: "partial stderr",
    exitCode: 7,
    signal: "SIGTERM",
  });
});

test("returns a clear timeout status when a WSL command is killed at its deadline", async () => {
  const result = await callRun(
    {
      execFileImpl: (_file, _args, _options, callback) => {
        const error = new Error("Command timed out");
        error.code = "ETIMEDOUT";
        error.killed = true;
        error.signal = "SIGTERM";
        callback(error, Buffer.from("partial stdout", "utf8"), Buffer.alloc(0));
      },
    },
    { command: "sleep 10", timeout: 10_000 },
  );

  assert.deepEqual(parseResult(result), {
    stdout: "partial stdout",
    stderr: "Command timed out after 10000 ms (SIGTERM)",
    exitCode: 124,
    signal: "SIGTERM",
    timedOut: true,
  });
});

test("rejects invalid command arguments before invoking WSL", async () => {
  let calls = 0;
  const result = await callRun({ execFileImpl: () => { calls += 1; } }, { command: "  ", timeout: 0 });

  assert.equal(calls, 0);
  assert.deepEqual(parseResult(result), {
    stdout: "",
    stderr: "command must be non-empty, at most 8192 characters, and contain no NUL bytes",
    exitCode: 2,
    signal: null,
  });
});

test("normalizes synchronous spawn errors", async () => {
  const result = await callRun(
    { execFileImpl: () => { throw new Error("spawn failed"); } },
    { command: "whoami" },
  );
  assert.deepEqual(parseResult(result), { stdout: "", stderr: "spawn failed", exitCode: 1, signal: null });
});

test("validates limits and resolves WSL defaults", () => {
  assert.match(validateCallArgs({ command: "whoami", timeout: 0 }).error, /timeout must be an integer/);
  assert.match(validateCallArgs({ command: "whoami", timeout: 300_001 }).error, /timeout must be an integer/);
  assert.match(validateCallArgs({ command: "x".repeat(8193) }).error, /at most 8192 characters/);
  assert.match(validateCallArgs({ command: "whoami" + String.fromCharCode(0) }).error, /NUL bytes/);
  assert.match(validateCallArgs({ command: "whoami", extra: true }).error, /only command and timeout/);
  assert.deepEqual(resolveExecutable({}), {
    file: "wsl.exe",
    prefixArgs: ["-u", "root", "-e", "bash", "-c"],
  });
});
