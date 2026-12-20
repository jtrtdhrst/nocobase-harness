const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { createServer, resolveExecutable, validateCallArgs, validateDocsArgs } = require("./server.js");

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

test("docs is read-only and requests a JSON command reference", async () => {
  let invocation;
  const server = createServer({
    platform: "linux",
    env: { NB_STUDIO_BIN: "/custom/nb-studio" },
    execFileImpl: (file, args, options, callback) => {
      invocation = { file, args, options };
      callback(null, Buffer.from('{"ok":true,"result":{"command":{"id":"issue:get"}}}', "utf8"), Buffer.alloc(0));
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "studio-mcp-docs-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    const docs = tools.find((tool) => tool.name === "docs");
    assert.ok(docs);
    assert.equal(docs.annotations.readOnlyHint, true);
    assert.equal(docs.annotations.destructiveHint, false);
    const result = await client.callTool({ name: "docs", arguments: { command: ["issue", "get"] } });
    assert.deepEqual(invocation.args, ["docs", "issue", "get", "--json"]);
    assert.equal(invocation.options.timeout, 60_000);
    assert.equal(parseResult(result).exitCode, 0);
    assert.match(parseResult(result).stdout, /issue:get/);
  } finally {
    await client.close();
    await server.close();
  }
});

test("rejects malformed docs arguments before running the CLI", () => {
  assert.deepEqual(validateDocsArgs(undefined), { command: [] });
  assert.match(validateDocsArgs({ command: ["issue", 5] }).error, /every command value must be a string/);
  assert.match(validateDocsArgs({ command: ["issue"], extra: true }).error, /only command is supported/);
  assert.match(validateDocsArgs({ command: Array(129).fill("issue") }).error, /at most 128 values/);
  assert.match(validateDocsArgs({ command: ["issue\u0000get"] }).error, /NUL bytes/);
});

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

test("rejects malformed or out-of-range arguments without running the CLI", () => {
  assert.match(validateCallArgs({ args: ["whoami", 3] }).error, /every arg must be a string/);
  assert.match(validateCallArgs({ args: ["whoami"], timeout: 0 }).error, /timeout must be an integer/);
  assert.match(validateCallArgs({ args: ["whoami"], timeout: 300_001 }).error, /timeout must be an integer/);
  assert.equal(resolveExecutable("linux", {}).file, "/home/milos/.local/bin/nb-studio");
});
