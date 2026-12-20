const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { createServer, resolveExecutable, validateCallArgs } = require("./server.js");

async function callRun(options, args) {
  const server = createServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "studio-mcp-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await client.callTool({ name: "run", arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
}

function parseResult(result) {
  const content = result.content;
  const entry = Array.isArray(content) ? content.find((item) => item.type === "text") : undefined;
  assert.ok(entry?.text, "expected JSON text result");
  return JSON.parse(entry.text);
}

async function callMany(options, calls) {
  const server = createServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "studio-mcp-concurrency-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await Promise.all(calls.map((args) => client.callTool({ name: "run", arguments: { args } })));
  } finally {
    await client.close();
    await server.close();
  }
}

test("runs the nb-studio executable directly on Linux", async () => {
  let invocation;
  const result = await callRun(
    {
      platform: "linux",
      env: { NB_STUDIO_BIN: "/custom/nb-studio" },
      execFileImpl: (file, args, options, callback) => {
        invocation = { file, args, options };
        callback(null, Buffer.from("version output", "utf8"), Buffer.alloc(0));
      },
    },
    { args: ["--version"] },
  );

  assert.equal(invocation.file, "/custom/nb-studio");
  assert.deepEqual(invocation.args, ["--version"]);
  assert.equal(invocation.options.timeout, 60_000);
  assert.equal(invocation.options.encoding, "buffer");
  assert.deepEqual(parseResult(result), { stdout: "version output", stderr: "", exitCode: 0, signal: null });
});

test("uses the configured WSL user and binary on Windows", async () => {
  let invocation;
  await callRun(
    {
      platform: "win32",
      env: { NB_STUDIO_WSL_USER: "milos", NB_STUDIO_WSL_PATH: "/home/milos/bin/nb-studio" },
      execFileImpl: (file, args, _options, callback) => {
        invocation = { file, args };
        callback(null, "ok", "");
      },
    },
    { args: ["project", "list", "--json"], timeout: 5000 },
  );

  assert.equal(invocation.file, "wsl.exe");
  assert.deepEqual(invocation.args, ["-u", "milos", "--", "/home/milos/bin/nb-studio", "project", "list", "--json"]);
});

test("serializes concurrent WSL CLI launches and keeps each response paired", async () => {
  let active = 0;
  let maxActive = 0;
  const results = await callMany(
    {
      platform: "win32",
      env: { NB_STUDIO_WSL_PATH: "/home/milos/bin/nb-studio" },
      execFileImpl: (_file, args, _options, callback) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        setTimeout(() => {
          active -= 1;
          callback(null, Buffer.from(`result:${args.at(-1)}`, "utf8"), Buffer.alloc(0));
        }, 5);
      },
    },
    [["issue", "search", "first"], ["issue", "search", "second"], ["issue", "search", "third"]],
  );

  assert.equal(maxActive, 1);
  assert.deepEqual(results.map((result) => parseResult(result).stdout), [
    "result:first",
    "result:second",
    "result:third",
  ]);
});

test("keeps independent Linux CLI launches concurrent", async () => {
  let active = 0;
  let maxActive = 0;
  const results = await callMany(
    {
      platform: "linux",
      execFileImpl: (_file, args, _options, callback) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        setTimeout(() => {
          active -= 1;
          callback(null, Buffer.from(`result:${args.at(-1)}`, "utf8"), Buffer.alloc(0));
        }, 5);
      },
    },
    [["first"], ["second"], ["third"]],
  );

  assert.equal(maxActive, 3);
  assert.deepEqual(results.map((result) => parseResult(result).stdout), [
    "result:first",
    "result:second",
    "result:third",
  ]);
});

test("keeps process failures numeric and includes their message", async () => {
  const result = await callRun(
    {
      platform: "linux",
      env: { NB_STUDIO_BIN: "/missing/nb-studio" },
      execFileImpl: (_file, _args, _options, callback) => {
        const error = new Error("not found");
        error.code = "ENOENT";
        callback(error, "", "");
      },
    },
    { args: ["--version"] },
  );

  assert.deepEqual(parseResult(result), { stdout: "", stderr: "not found", exitCode: 1, signal: null });
});

test("preserves a normal CLI exit code and both output streams", async () => {
  const result = await callRun(
    {
      platform: "linux",
      execFileImpl: (_file, _args, _options, callback) => {
        const error = new Error("command exited with status 7");
        error.code = 7;
        callback(error, Buffer.from("partial stdout", "utf8"), Buffer.from("validation failed", "utf8"));
      },
    },
    { args: ["project", "list", "--json"] },
  );

  assert.deepEqual(parseResult(result), {
    stdout: "partial stdout",
    stderr: "validation failed",
    exitCode: 7,
    signal: null,
  });
});


test("decodes WSL UTF-16 output and normalizes unsigned exit codes", async () => {
  const diagnostic = "Próba połączenia nie powiodła się. Kod błędu: Wsl/Service/0x8007274c.";
  const result = await callRun(
    {
      platform: "win32",
      env: { NB_STUDIO_WSL_PATH: "/home/milos/bin/nb-studio" },
      execFileImpl: (file, args, options, callback) => {
        assert.equal(options.encoding, "buffer");
        const error = new Error("WSL service unavailable");
        error.code = 0xffff_ffff;
        callback(error, Buffer.from(diagnostic, "utf16le"), Buffer.alloc(0));
      },
    },
    { args: ["issue", "subscribe", "PM-28", "--json"] },
  );

  assert.deepEqual(parseResult(result), {
    stdout: diagnostic,
    stderr: "WSL service unavailable",
    exitCode: 1,
    signal: null,
  });
});

test("returns a clear timeout status when nb-studio hangs", async () => {
  const result = await callRun(
    {
      platform: "linux",
      execFileImpl: (_file, _args, _options, callback) => {
        const error = new Error("Command timed out");
        error.code = "ETIMEDOUT";
        error.killed = true;
        error.signal = "SIGTERM";
        callback(error, Buffer.from("partial stdout", "utf8"), Buffer.alloc(0));
      },
    },
    { args: ["auth", "list"], timeout: 10_000 },
  );

  assert.deepEqual(parseResult(result), {
    stdout: "partial stdout",
    stderr: "Command timed out after 10000 ms (SIGTERM)",
    exitCode: 124,
    signal: "SIGTERM",
    timedOut: true,
  });
});

test("rejects malformed or out-of-range arguments without running the CLI", () => {
  assert.match(validateCallArgs({ args: ["whoami", 3] }).error, /every arg must be a string/);
  assert.match(validateCallArgs({ args: ["whoami"], unexpected: true }).error, /only args and timeout/);
  assert.match(validateCallArgs(["whoami"]).error, /args must be an array/);
  assert.match(validateCallArgs({ args: ["whoami"], timeout: 0 }).error, /timeout must be an integer/);
  assert.match(validateCallArgs({ args: ["whoami"], timeout: 300_001 }).error, /timeout must be an integer/);
  assert.equal(resolveExecutable("linux", {}).file, "/home/milos/.local/bin/nb-studio");
});
