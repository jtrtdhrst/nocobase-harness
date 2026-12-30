const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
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

async function callTool(options, name, args = {}) {
  const server = createServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "studio-mcp-memory-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
}

function makeMemoryRepository() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nocobase-studio-memory-"));
  const repoRoot = path.join(workspaceRoot, "repo");
  fs.mkdirSync(repoRoot);
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.name", "NocoBase MCP test");
  git("config", "user.email", "nocobase-mcp-test@example.invalid");
  fs.writeFileSync(path.join(repoRoot, "README.md"), "fixture\n");
  git("add", "README.md");
  git("commit", "-m", "test fixture");
  git("switch", "-c", "agent/memory-e2e");
  return { workspaceRoot, repoRoot, git };
}

function memoryContent(body = "Keep this project fact for the next agent.", modified = "2026-12-20") {
  return `---\nname: Project memory test\ndescription: Check project memory tools\ntype: project\nmodified: ${modified}\n---\n\n${body}\n`;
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

test("lists typed project memory tools alongside the CLI bridge", async () => {
  const server = createServer({ platform: "linux", env: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "studio-mcp-list-tools-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), [
      "run",
      "studio_docs",
      "studio_overview",
      "studio_task_board",
      "studio_issue_progress",
      "studio_queue_wait",
      "studio_issue_runs",
      "studio_run_events",
      "studio_runtime_work",
      "studio_runtime_runs",
      "studio_start_issue",
      "issue_search",
      "issue_get",
      "issue_create",
      "issue_update",
      "issue_comment_add",
      "issue_comment_list",
      "issue_status_list",
      "project_memory_list",
      "project_memory_read",
      "project_memory_create",
      "project_memory_update",
      "project_memory_delete",
      "knowledge_list",
      "knowledge_read",
      "knowledge_create",
      "knowledge_update",
      "knowledge_delete",
      "knowledge_restore",
    ]);
    assert.equal(tools.find((tool) => tool.name === "project_memory_delete").annotations.destructiveHint, true);
    assert.equal(tools.find((tool) => tool.name === "knowledge_delete").annotations.destructiveHint, true);
    assert.equal(tools.find((tool) => tool.name === "studio_docs").annotations.readOnlyHint, true);
    assert.equal(tools.find((tool) => tool.name === "studio_overview").annotations.readOnlyHint, true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("studio_docs reads live command documentation without passing through a shell", async () => {
  let invocation;
  const options = {
    platform: "linux",
    env: { NB_STUDIO_BIN: "/custom/nb-studio" },
    execFileImpl: (file, args, execOptions, callback) => {
      invocation = { file, args, execOptions };
      callback(null, Buffer.from("issue update docs", "utf8"), Buffer.alloc(0));
    },
  };
  const result = await callTool(options, "studio_docs", { topic: ["issue", "update"] });
  assert.equal(parseResult(result).stdout, "issue update docs");
  assert.equal(invocation.file, "/custom/nb-studio");
  assert.deepEqual(invocation.args, ["docs", "issue", "update", "--json"]);
  assert.equal(invocation.execOptions.encoding, "buffer");
});

test("studio_docs rejects malformed topics before invoking nb-studio", async () => {
  const options = { platform: "linux", env: {}, execFileImpl: () => { throw new Error("must not execute invalid input"); } };
  const stringTopic = await callTool(options, "studio_docs", { topic: "issue update" });
  assert.equal(stringTopic.isError, true);
  assert.equal(parseResult(stringTopic).error.code, "INVALID_ARGUMENT");
  const optionTopic = await callTool(options, "studio_docs", { topic: ["issue", "--file"] });
  assert.equal(optionTopic.isError, true);
});

test("Studio diagnostic tools map to native read-only nb-studio commands", async () => {
  const cases = [
    { name: "studio_queue_wait", input: { issue: "PM-46", agent: "agent-1" }, expected: ["board", "wait", "PM-46", "agent-1", "--json"] },
    { name: "studio_issue_runs", input: { issue: "PM-46", limit: 5, pageToken: "page-2" }, expected: ["issue", "runs", "PM-46", "--limit", "5", "--page-token", "page-2", "--json"] },
    { name: "studio_run_events", input: { run: "run-1", types: ["error", "toolResult"], after: 12, limit: 25 }, expected: ["run", "events", "run-1", "--type", "error", "--type", "toolResult", "--after", "12", "--limit", "25", "--json"] },
    { name: "studio_runtime_work", input: { runtime: "runner-1" }, expected: ["runtime", "work", "runner-1", "--json"] },
    { name: "studio_runtime_runs", input: { runtime: "runner-1", cursor: "cursor-2" }, expected: ["runtime", "runs", "runner-1", "--cursor", "cursor-2", "--json"] },
  ];

  for (const entry of cases) {
    let invocation;
    const result = await callTool({
      platform: "linux",
      execFileImpl: (file, args, options, callback) => {
        invocation = { file, args, options };
        callback(null, Buffer.from(JSON.stringify({ ok: true, result: { data: [] } }), "utf8"), Buffer.alloc(0));
      },
    }, entry.name, entry.input);
    assert.deepEqual(invocation.args, entry.expected, entry.name);
    assert.equal(parseResult(result).exitCode, 0, entry.name);
    assert.equal(invocation.options.shell, undefined, "native CLI arguments must not pass through a shell");
  }
});

test("Studio diagnostic tools reject malformed pagination and unknown arguments before execution", async () => {
  let invoked = false;
  const result = await callTool({
    platform: "linux",
    execFileImpl: () => { invoked = true; },
  }, "studio_run_events", { run: "run-1", after: -1 });
  assert.equal(result.isError, true);
  assert.equal(parseResult(result).error.code, "INVALID_ARGUMENT");
  assert.equal(invoked, false);

  const unknown = await callTool({
    platform: "linux",
    execFileImpl: () => { invoked = true; },
  }, "studio_issue_runs", { issue: "PM-46", surprise: true });
  assert.equal(unknown.isError, true);
  assert.equal(parseResult(unknown).error.code, "INVALID_ARGUMENT");
  assert.equal(invoked, false);
});
test("studio_task_board summarizes waits and runner queue without returning task descriptions", async () => {
  const board = {
    ok: true,
    result: { data: { rows: [
      {
        state: "waiting",
        blockedBy: { identifier: "PM-46", title: "Preview CI" },
        waiting: { kind: "question", since: "2026-12-21T17:00:00Z", viewerDecides: true, waitingFor: [{ name: "Super Admin" }] },
        run: null,
        queue: null,
        issue: { id: "issue-1", identifier: "PM-39", title: "Contacts", description: "large private project brief", statusKey: "blocked", priority: "medium", owner: { name: "Super Admin" }, executorName: "Lead Agent", next: "Resume after preview E2E.", updatedAt: "2026-12-21T17:00:00Z" },
      },
      {
        state: "queued",
        blockedBy: null,
        waiting: null,
        run: { id: "run-2", status: "queued", runnerName: null, since: "2026-12-21T17:01:00Z", attempt: 1, maxAttempts: 5 },
        queue: { reason: "runnersBusy", position: 3, agentPosition: 2, until: null, tool: "codex", missing: [], detail: "Both compatible runners are busy" },
        issue: { id: "issue-2", identifier: "PM-46", title: "Preview CI", statusKey: "in_progress", executorName: "Lead Agent", next: "Check deploys." },
      },
    ] } },
  };
  const result = await callTool({
    platform: "linux",
    execFileImpl: (_file, args, options, callback) => {
      assert.equal(options.timeout, 60_000);
      assert.deepEqual(args, ["board", "get", "--project", "project-1", "--json"]);
      callback(null, Buffer.from(JSON.stringify(board), "utf8"), Buffer.alloc(0));
    },
  }, "studio_task_board", { projectId: "project-1", statuses: ["blocked", "in_progress"], limit: 1 });

  const summary = parseResult(result);
  assert.equal(summary.ok, true);
  assert.equal(summary.total, 2);
  assert.deepEqual(summary.counts, { blocked: 1, in_progress: 1 });
  assert.equal(summary.returned, 1);
  assert.equal(summary.truncated, true);
  assert.equal(summary.issues[0].identifier, "PM-39");
  assert.equal(summary.issues[0].blockedBy.identifier, "PM-46");
  assert.equal(summary.issues[0].waiting.viewerDecides, true);
  assert.equal(Object.hasOwn(summary.issues[0], "description"), false);

  const queued = parseResult(await callTool({
    platform: "linux",
    execFileImpl: (_file, _args, _options, callback) => callback(null, Buffer.from(JSON.stringify(board), "utf8"), Buffer.alloc(0)),
  }, "studio_task_board", { projectId: "project-1", statuses: ["in_progress"] }));
  assert.equal(queued.issues[0].queue.reason, "runnersBusy");
  assert.equal(queued.issues[0].queue.position, 3);
});

test("studio task board rejects unsupported filters before invoking nb-studio", async () => {
  const options = { platform: "linux", env: {}, execFileImpl: () => { throw new Error("must not execute invalid input"); } };
  const unknownStatus = await callTool(options, "studio_task_board", { projectId: "project-1", statuses: ["running"] });
  assert.equal(unknownStatus.isError, true);
  assert.equal(parseResult(unknownStatus).error.code, "INVALID_ARGUMENT");
  const duplicateStatus = await callTool(options, "studio_task_board", { projectId: "project-1", statuses: ["blocked", "blocked"] });
  assert.equal(duplicateStatus.isError, true);
  const badLimit = await callTool(options, "studio_task_board", { projectId: "project-1", limit: 0 });
  assert.equal(badLimit.isError, true);
});

test("studio progress and guarded start call only documented Studio CLI commands", async () => {
  const invocations = [];
  const options = {
    platform: "linux",
    execFileImpl: (_file, args, _execOptions, callback) => {
      invocations.push(args);
      callback(null, Buffer.from(JSON.stringify({ ok: true, result: { data: { state: "queued" } } }), "utf8"), Buffer.alloc(0));
    },
  };
  const progress = await callTool(options, "studio_issue_progress", { issue: "PM-46" });
  assert.equal(parseResult(progress).exitCode, 0);
  assert.deepEqual(invocations[0], ["issue", "progress", "PM-46", "--json"]);
  const start = await callTool(options, "studio_start_issue", { issue: "PM-12" });
  assert.equal(parseResult(start).exitCode, 0);
  assert.deepEqual(invocations[1], ["board", "start", "PM-12", "--json"]);
});

test("studio issue progress and start reject malformed arguments", async () => {
  const options = { platform: "linux", env: {}, execFileImpl: () => { throw new Error("must not execute invalid input"); } };
  const empty = await callTool(options, "studio_issue_progress", { issue: "  " });
  assert.equal(empty.isError, true);
  assert.equal(parseResult(empty).error.code, "INVALID_ARGUMENT");
  const extra = await callTool(options, "studio_start_issue", { issue: "PM-12", force: true });
  assert.equal(extra.isError, true);
});

test("studio_overview reads each operations section sequentially and keeps partial errors", async () => {
  const invocations = [];
  const timeouts = [];
  let active = 0;
  let maxActive = 0;
  const options = {
    platform: "win32",
    env: { NB_STUDIO_WSL_PATH: "/home/milos/bin/nb-studio" },
    execFileImpl: (_file, args, execOptions, callback) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      timeouts.push(execOptions.timeout);
      invocations.push(args.slice(4));
      setTimeout(() => {
        active -= 1;
        if (args.at(-2) === "agent" || (args.includes("agent") && args.at(-1) === "--json")) {
          const error = new Error("HTTP 502 from Studio");
          error.code = 2;
          callback(error, Buffer.alloc(0), Buffer.from("HTTP 502 from Studio", "utf8"));
          return;
        }
        callback(null, Buffer.from(JSON.stringify({ ok: true, command: args.at(-2), result: { data: [] } }), "utf8"), Buffer.alloc(0));
      }, 2);
    },
  };
  const result = parseResult(await callTool(options, "studio_overview"));
  assert.equal(result.ok, false);
  assert.equal(result.checks.length, 6);
  assert.equal(result.checks.find((check) => check.name === "agents").ok, false);
  assert.match(result.checks.find((check) => check.name === "agents").stderr, /HTTP 502/);
  assert.equal(maxActive, 1);
  assert.deepEqual(timeouts, [30_000, 30_000, 30_000, 30_000, 30_000, 30_000]);
  assert.deepEqual(invocations, [
    ["whoami", "--json"],
    ["project", "list", "--json"],
    ["issue", "search", "--limit", "5", "--json"],
    ["agent", "list", "--json"],
    ["runtime", "list", "--json"],
    ["project-manager", "get", "--json"],
  ]);
});

test("studio_overview does not treat invalid JSON envelopes as healthy", async () => {
  let invocation = 0;
  const options = {
    platform: "linux",
    env: {},
    execFileImpl: (_file, _args, _execOptions, callback) => {
      invocation += 1;
      const output = invocation === 1 ? "null" : JSON.stringify({ ok: true, result: { data: [] } });
      callback(null, Buffer.from(output, "utf8"), Buffer.alloc(0));
    },
  };
  const result = parseResult(await callTool(options, "studio_overview"));
  assert.equal(result.ok, false);
  assert.equal(result.checks[0].ok, false);
  assert.equal(result.checks[1].ok, true);
  assert.equal(invocation, 6);
});

test("project memory MCP tools complete create, read, update and delete on a task branch", async (t) => {
  const fixture = makeMemoryRepository();
  t.after(() => fs.rmSync(fixture.workspaceRoot, { recursive: true, force: true }));
  const options = {
    platform: "linux",
    env: {
      NB_STUDIO_MEMORY_WORKSPACE_ROOT: fixture.workspaceRoot,
      NB_STUDIO_MEMORY_DEFAULT_BRANCH: "main",
    },
    cwd: fixture.workspaceRoot,
  };

  const emptyList = parseResult(await callTool(options, "project_memory_list", { repoPath: "repo" }));
  assert.equal(emptyList.ok, true);
  assert.deepEqual(emptyList.memories, []);

  const create = await callTool(options, "project_memory_create", {
    repoPath: "repo",
    slug: "mcp-e2e-memory",
    content: memoryContent(),
  });
  const created = parseResult(create);
  assert.equal(create.isError, undefined);
  assert.equal(created.operation, "created");
  assert.equal(created.branch, "agent/memory-e2e");
  assert.match(created.sha256, /^[a-f0-9]{64}$/);

  const readResult = await callTool(options, "project_memory_read", { repoPath: "repo", slug: "mcp-e2e-memory" });
  const read = parseResult(readResult);
  assert.equal(read.content, memoryContent());
  assert.equal(read.sha256, created.sha256);

  const staleUpdate = await callTool(options, "project_memory_update", {
    repoPath: "repo",
    slug: "mcp-e2e-memory",
    expectedSha256: "0".repeat(64),
    content: memoryContent("A stale update must not overwrite the current memory.", "2026-12-21"),
  });
  assert.equal(staleUpdate.isError, true);
  assert.equal(parseResult(staleUpdate).error.code, "MEMORY_CONTENT_CONFLICT");
  assert.equal(parseResult(await callTool(options, "project_memory_read", { repoPath: "repo", slug: "mcp-e2e-memory" })).content, memoryContent());

  const update = await callTool(options, "project_memory_update", {
    repoPath: "repo",
    slug: "mcp-e2e-memory",
    expectedSha256: read.sha256,
    content: memoryContent("The current rule was confirmed in the E2E test.", "2026-12-21"),
  });
  const updated = parseResult(update);
  assert.equal(updated.operation, "updated");
  assert.notEqual(updated.sha256, read.sha256);

  const listing = parseResult(await callTool(options, "project_memory_list", { repoPath: "repo" }));
  assert.equal(listing.memories.length, 1);
  assert.equal(listing.memories[0].slug, "mcp-e2e-memory");
  assert.equal(listing.memories[0].sha256, updated.sha256);

  const deletion = await callTool(options, "project_memory_delete", {
    repoPath: "repo",
    slug: "mcp-e2e-memory",
    expectedSha256: updated.sha256,
  });
  assert.equal(parseResult(deletion).operation, "deleted");
  const afterDelete = parseResult(await callTool(options, "project_memory_list", { repoPath: "repo" }));
  assert.deepEqual(afterDelete.memories, []);
});

test("project memory writes reject the default branch and paths outside the workspace", async (t) => {
  const fixture = makeMemoryRepository();
  t.after(() => fs.rmSync(fixture.workspaceRoot, { recursive: true, force: true }));
  const options = {
    platform: "linux",
    env: {
      NB_STUDIO_MEMORY_WORKSPACE_ROOT: fixture.workspaceRoot,
      NB_STUDIO_MEMORY_DEFAULT_BRANCH: "main",
    },
    cwd: fixture.workspaceRoot,
  };
  fixture.git("switch", "main");
  const result = await callTool(options, "project_memory_create", {
    repoPath: "repo",
    slug: "blocked-main-write",
    content: memoryContent(),
  });
  assert.equal(result.isError, true);
  assert.equal(parseResult(result).error.code, "MEMORY_DEFAULT_BRANCH_PROTECTED");
  assert.equal(fs.existsSync(path.join(fixture.repoRoot, ".nb-studio/memory/blocked-main-write.md")), false);

  fixture.git("switch", "agent/memory-e2e");
  const outside = await callTool(options, "project_memory_list", { repoPath: "../outside" });
  assert.equal(outside.isError, true);
  assert.equal(parseResult(outside).error.code, "MEMORY_PATH_OUTSIDE_WORKSPACE");
});

test("concurrent updates using one memory hash cannot overwrite one another", async (t) => {
  const fixture = makeMemoryRepository();
  t.after(() => fs.rmSync(fixture.workspaceRoot, { recursive: true, force: true }));
  const options = {
    platform: "linux",
    env: {
      NB_STUDIO_MEMORY_WORKSPACE_ROOT: fixture.workspaceRoot,
      NB_STUDIO_MEMORY_DEFAULT_BRANCH: "main",
    },
    cwd: fixture.workspaceRoot,
  };
  const created = parseResult(await callTool(options, "project_memory_create", {
    repoPath: "repo",
    slug: "concurrent-memory",
    content: memoryContent(),
  }));
  const first = memoryContent("First concurrent update.", "2026-12-21");
  const second = memoryContent("Second concurrent update.", "2026-12-22");
  const results = await Promise.all([
    callTool(options, "project_memory_update", { repoPath: "repo", slug: "concurrent-memory", expectedSha256: created.sha256, content: first }),
    callTool(options, "project_memory_update", { repoPath: "repo", slug: "concurrent-memory", expectedSha256: created.sha256, content: second }),
  ]);
  assert.equal(results.filter((result) => !result.isError).length, 1);
  assert.equal(results.filter((result) => result.isError && parseResult(result).error.code === "MEMORY_CONTENT_CONFLICT").length, 1);
  const stored = parseResult(await callTool(options, "project_memory_read", { repoPath: "repo", slug: "concurrent-memory" }));
  assert.ok([first, second].includes(stored.content));
});

test("memory limits warn at 45 entries and block a 51st entry", async (t) => {
  const fixture = makeMemoryRepository();
  t.after(() => fs.rmSync(fixture.workspaceRoot, { recursive: true, force: true }));
  const memoryDir = path.join(fixture.repoRoot, ".nb-studio", "memory");
  fs.mkdirSync(memoryDir, { recursive: true });
  for (let index = 0; index < 50; index += 1) {
    fs.writeFileSync(path.join(memoryDir, `existing-${index}.md`), memoryContent(`Memory ${index}.`));
  }
  const options = {
    platform: "linux",
    env: {
      NB_STUDIO_MEMORY_WORKSPACE_ROOT: fixture.workspaceRoot,
      NB_STUDIO_MEMORY_DEFAULT_BRANCH: "main",
    },
    cwd: fixture.workspaceRoot,
  };
  const listing = parseResult(await callTool(options, "project_memory_list", { repoPath: "repo" }));
  assert.equal(listing.memories.length, 50);
  assert.match(listing.warnings[0], /tidy up before exceeding 50/);
  const result = await callTool(options, "project_memory_create", {
    repoPath: "repo",
    slug: "fifty-first",
    content: memoryContent(),
  });
  assert.equal(result.isError, true);
  assert.equal(parseResult(result).error.code, "MEMORY_LIMIT_REACHED");
});

test("project memory tools reject invalid metadata, oversize entries and unsafe slugs", async (t) => {
  const fixture = makeMemoryRepository();
  t.after(() => fs.rmSync(fixture.workspaceRoot, { recursive: true, force: true }));
  const options = {
    platform: "linux",
    env: {
      NB_STUDIO_MEMORY_WORKSPACE_ROOT: fixture.workspaceRoot,
      NB_STUDIO_MEMORY_DEFAULT_BRANCH: "main",
    },
    cwd: fixture.workspaceRoot,
  };
  const invalidType = await callTool(options, "project_memory_create", {
    repoPath: "repo",
    slug: "invalid-type",
    content: memoryContent("body", "2026-02-31").replace("type: project", "type: unknown"),
  });
  assert.equal(invalidType.isError, true);
  assert.equal(parseResult(invalidType).error.code, "INVALID_ARGUMENT");

  const oversized = await callTool(options, "project_memory_create", {
    repoPath: "repo",
    slug: "oversized-entry",
    content: memoryContent("x".repeat(17 * 1024)),
  });
  assert.equal(oversized.isError, true);
  assert.match(parseResult(oversized).error.message, /at most 16384 bytes/);

  const unsafeSlug = await callTool(options, "project_memory_read", { repoPath: "repo", slug: "../README" });
  assert.equal(unsafeSlug.isError, true);
  assert.equal(parseResult(unsafeSlug).error.code, "INVALID_ARGUMENT");
});

test("Knowledge MCP tools map to supported nb-studio commands and preserve CLI argument boundaries", async () => {
  const invocations = [];
  const options = {
    platform: "linux",
    env: {},
    execFileImpl: (file, args, execOptions, callback) => {
      invocations.push({ file, args, execOptions });
      callback(null, Buffer.from('{"ok":true}', "utf8"), Buffer.alloc(0));
    },
  };
  const calls = [
    ["knowledge_list", { projectId: "project-1" }, ["kb", "list", "--project", "project-1", "--json"]],
    ["knowledge_read", { docId: "doc-1", projectId: "project-1", version: 3 }, ["kb", "read", "doc-1", "--project", "project-1", "--version", "3", "--json"]],
    ["knowledge_create", { scope: "project", projectId: "project-1", kind: "article", title: "A title", slug: "a-title", summary: "Short summary", content: "line one\nline two" }, ["kb", "doc", "create", "--scope", "project", "--kind", "article", "--title", "A title", "--owner", "project-1", "--slug", "a-title", "--summary", "Short summary", "--content", "line one\nline two", "--json"]],
    ["knowledge_update", { docId: "doc-1", expectedVersion: 3, title: "Changed title", content: "new body", note: "Updated by E2E" }, ["kb", "doc", "update", "doc-1", "--expected-version", "3", "--title", "Changed title", "--content", "new body", "--note", "Updated by E2E", "--json"]],
    ["knowledge_delete", { docId: "doc-1" }, ["kb", "doc", "archive", "doc-1", "--yes", "--json"]],
    ["knowledge_restore", { docId: "doc-1" }, ["kb", "doc", "restore", "doc-1", "--json"]],
  ];
  for (const [name, args, expected] of calls) {
    const result = await callTool(options, name, args);
    assert.equal(parseResult(result).exitCode, 0);
    assert.deepEqual(invocations.at(-1).args, expected);
    assert.equal(invocations.at(-1).execOptions.encoding, "buffer");
  }
});

test("Knowledge MCP tools reject missing versions, unsafe values and oversized content", async () => {
  const options = { platform: "linux", env: {}, execFileImpl: () => { throw new Error("must not execute invalid input"); } };
  const missingVersion = await callTool(options, "knowledge_update", { docId: "doc-1", content: "new" });
  assert.equal(missingVersion.isError, true);
  assert.equal(parseResult(missingVersion).error.code, "INVALID_ARGUMENT");

  const folderWithContent = await callTool(options, "knowledge_create", {
    scope: "project", projectId: "project-1", kind: "folder", title: "Folder", content: "not allowed",
  });
  assert.equal(folderWithContent.isError, true);

  const oversized = await callTool(options, "knowledge_update", {
    docId: "doc-1", expectedVersion: 1, content: "x".repeat(17 * 1024),
  });
  assert.equal(oversized.isError, true);
  assert.match(parseResult(oversized).error.message, /at most 16384 bytes/);
});

test("retries when WSL fails before nb-studio starts", async () => {
  let calls = 0;
  const result = await callRun(
    {
      platform: "win32",
      retryDelayMs: 0,
      env: { NB_STUDIO_WSL_PATH: "/home/milos/bin/nb-studio" },
      execFileImpl: (_file, _args, _options, callback) => {
        calls += 1;
        if (calls === 1) {
          const error = new Error("Command failed");
          error.code = 1;
          callback(
            error,
            Buffer.alloc(0),
            Buffer.from("<3>WSL (2 - Relay) ERROR: CreateProcessParseCommon:996: getpwnam(milos) failed 5", "utf16le"),
          );
          return;
        }
        callback(null, Buffer.from('{"ok":true}', "utf8"), Buffer.alloc(0));
      },
    },
    { args: ["whoami", "--json"] },
  );

  assert.equal(calls, 2);
  assert.deepEqual(parseResult(result), { stdout: '{"ok":true}', stderr: "", exitCode: 0, signal: null });
});

test("does not retry an nb-studio failure after the process started", async () => {
  let calls = 0;
  const result = await callRun(
    {
      platform: "win32",
      retryDelayMs: 0,
      env: { NB_STUDIO_WSL_PATH: "/home/milos/bin/nb-studio" },
      execFileImpl: (_file, _args, _options, callback) => {
        calls += 1;
        const error = new Error("command exited with status 4");
        error.code = 4;
        callback(error, Buffer.from("", "utf8"), Buffer.from("getpwnam not found in report", "utf8"));
      },
    },
    { args: ["whoami", "--json"] },
  );

  assert.equal(calls, 1);
  assert.deepEqual(parseResult(result), {
    stdout: "",
    stderr: "getpwnam not found in report",
    exitCode: 4,
    signal: null,
  });
});
