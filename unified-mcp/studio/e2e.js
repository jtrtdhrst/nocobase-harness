const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");

function decodeToolResult(result, command) {
  if (result.isError) throw new Error(`${command}: MCP returned an error`);
  const entry = result.content?.find((item) => item.type === "text");
  if (!entry?.text) throw new Error(`${command}: MCP returned no text content`);
  const payload = JSON.parse(entry.text);
  if (payload.exitCode !== 0) {
    let cliFailure = "";
    try {
      const envelope = JSON.parse(payload.stdout);
      if (!envelope.ok && envelope.error?.message) {
        cliFailure = [envelope.error.code, envelope.error.message].filter(Boolean).join(": ");
      }
    } catch {
      // The command may fail before nb-studio returns its JSON envelope.
    }
    const details = [cliFailure, payload.stderr?.trim()].filter(Boolean).join(" | ");
    throw new Error(`${command}: exit ${payload.exitCode}${details ? `: ${details}` : ""}`);
  }
  return payload;
}

function decodeMemoryResult(result, command) {
  if (result.isError) {
    const text = result.content?.find((item) => item.type === "text")?.text || "MCP returned an error";
    throw new Error(`${command}: ${text}`);
  }
  const entry = result.content?.find((item) => item.type === "text");
  if (!entry?.text) throw new Error(`${command}: MCP returned no text content`);
  return JSON.parse(entry.text);
}

function decodeCliEnvelope(result, command) {
  const payload = decodeToolResult(result, command);
  let envelope;
  try {
    envelope = JSON.parse(payload.stdout);
  } catch {
    throw new Error(`${command}: nb-studio returned invalid JSON`);
  }
  if (!envelope.ok) throw new Error(`${command}: ${envelope.error?.code || "nb-studio failed"}: ${envelope.error?.message || ""}`);
  return envelope.result?.data;
}

function memoryContent(body, modified) {
  return `---\nname: Project memory E2E\ndescription: Check project memory through MCP\ntype: project\nmodified: ${modified}\n---\n\n${body}\n`;
}

function createMemoryFixture() {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nocobase-studio-mcp-e2e-"));
  const repoRoot = path.join(workspaceRoot, "repo");
  fs.mkdirSync(repoRoot);
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.name", "NocoBase MCP E2E");
  git("config", "user.email", "nocobase-mcp-e2e@example.invalid");
  fs.writeFileSync(path.join(repoRoot, "README.md"), "temporary E2E repository\n");
  git("add", "README.md");
  git("commit", "-m", "create temporary E2E repository");
  git("switch", "-c", "agent/memory-e2e");
  return workspaceRoot;
}

async function exerciseMemoryCrud(client, workspaceRoot) {
  const repoPath = "repo";
  const listBefore = decodeMemoryResult(await client.callTool({ name: "project_memory_list", arguments: { repoPath } }), "project_memory_list before");
  assert.equal(listBefore.ok, true);
  assert.deepEqual(listBefore.memories, []);

  const created = decodeMemoryResult(await client.callTool({
    name: "project_memory_create",
    arguments: { repoPath, slug: "mcp-live-e2e", content: memoryContent("Created through the NocoBase Studio MCP.", "2026-12-20") },
  }), "project_memory_create");
  assert.equal(created.operation, "created");
  assert.equal(created.branch, "agent/memory-e2e");

  const read = decodeMemoryResult(await client.callTool({
    name: "project_memory_read",
    arguments: { repoPath, slug: "mcp-live-e2e" },
  }), "project_memory_read after create");
  assert.equal(read.content, memoryContent("Created through the NocoBase Studio MCP.", "2026-12-20"));
  assert.equal(read.sha256, created.sha256);

  const updated = decodeMemoryResult(await client.callTool({
    name: "project_memory_update",
    arguments: {
      repoPath,
      slug: "mcp-live-e2e",
      expectedSha256: read.sha256,
      content: memoryContent("Updated through the NocoBase Studio MCP.", "2026-12-21"),
    },
  }), "project_memory_update");
  assert.equal(updated.operation, "updated");
  assert.notEqual(updated.sha256, read.sha256);

  const listAfterUpdate = decodeMemoryResult(await client.callTool({ name: "project_memory_list", arguments: { repoPath } }), "project_memory_list after update");
  assert.equal(listAfterUpdate.memories.length, 1);
  assert.equal(listAfterUpdate.memories[0].sha256, updated.sha256);

  const deleted = decodeMemoryResult(await client.callTool({
    name: "project_memory_delete",
    arguments: { repoPath, slug: "mcp-live-e2e", expectedSha256: updated.sha256 },
  }), "project_memory_delete");
  assert.equal(deleted.operation, "deleted");
  const listAfterDelete = decodeMemoryResult(await client.callTool({ name: "project_memory_list", arguments: { repoPath } }), "project_memory_list after delete");
  assert.deepEqual(listAfterDelete.memories, []);
  console.log("PASS project memory list/read/create/update/delete on a temporary task branch");
}

async function exerciseKnowledgeCrud(client, projectId) {
  const slug = `mcp-e2e-${Date.now()}`;
  const title = `Temporary MCP E2E ${slug}`;
  const initialContent = "Temporary knowledge document created by the MCP E2E test.";
  const updatedContent = "Temporary knowledge document edited by the MCP E2E test.";
  let docId;
  let archived = false;
  try {
    const before = decodeCliEnvelope(await client.callTool({ name: "knowledge_list", arguments: { projectId } }), "knowledge_list before");
    assert.ok(Array.isArray(before));
    assert.equal(before.some((doc) => doc.slug === slug), false);

    decodeToolResult(await client.callTool({
      name: "knowledge_create",
      arguments: { scope: "project", projectId, title, slug, summary: "Temporary E2E fixture; archived after testing.", content: initialContent },
    }), "knowledge_create");

    const afterCreate = decodeCliEnvelope(await client.callTool({ name: "knowledge_list", arguments: { projectId } }), "knowledge_list after create");
    const created = afterCreate.find((doc) => doc.slug === slug);
    assert.ok(created, "created knowledge document must appear in the project list");
    docId = created.id;

    const read = decodeCliEnvelope(await client.callTool({ name: "knowledge_read", arguments: { docId, projectId } }), "knowledge_read after create");
    assert.ok(JSON.stringify(read).includes(initialContent));

    decodeToolResult(await client.callTool({
      name: "knowledge_update",
      arguments: { docId, expectedVersion: created.version, content: updatedContent, note: "E2E edit" },
    }), "knowledge_update");
    const afterUpdate = decodeCliEnvelope(await client.callTool({ name: "knowledge_read", arguments: { docId, projectId } }), "knowledge_read after update");
    assert.ok(JSON.stringify(afterUpdate).includes(updatedContent));

    decodeToolResult(await client.callTool({ name: "knowledge_delete", arguments: { docId } }), "knowledge_delete");
    archived = true;
    const afterDelete = decodeCliEnvelope(await client.callTool({ name: "knowledge_list", arguments: { projectId } }), "knowledge_list after archive");
    assert.equal(afterDelete.some((doc) => doc.slug === slug), false);
    console.log("PASS Knowledge list/create/read/update/delete (archive) against NocoBase Studio");
  } finally {
    if (docId && !archived) {
      await client.callTool({ name: "knowledge_delete", arguments: { docId } }).catch(() => undefined);
    }
  }
}

async function main() {
  const workspaceRoot = createMemoryFixture();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, "server.js")],
    env: {
      ...process.env,
      NB_STUDIO_MEMORY_WORKSPACE_ROOT: workspaceRoot,
      NB_STUDIO_MEMORY_DEFAULT_BRANCH: "main",
    },
  });
  const client = new Client({ name: "nocobase-studio-mcp-e2e", version: "1.0.0" });

  try {
    await client.connect(transport);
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

    const commands = process.env.NB_STUDIO_E2E_MEMORY_ONLY === "1" ? [] : [
      ["--version"],
      ["whoami", "--json"],
      ["memory", "list", "--json"],
      ["project", "list", "--json"],
      ["issue", "search", "--limit", "1", "--json"],
      ["runtime", "list", "--json"],
    ];
    if (commands.length) {
      const docs = decodeToolResult(await client.callTool({
        name: "studio_docs",
        arguments: { topic: ["issue"] },
      }), "studio_docs issue");
      assert.ok(docs.stdout.length > 0, "Studio must return issue command documentation");
      console.log("PASS studio_docs issue");
      for (const topic of [
        ["board", "get"],
        ["issue", "progress"],
        ["board", "start"],
        ["board", "wait"],
        ["issue", "runs"],
        ["run", "events"],
        ["runtime", "work"],
        ["runtime", "runs"],
      ]) {
        const docResult = decodeToolResult(await client.callTool({
          name: "studio_docs",
          arguments: { topic },
        }), `studio_docs ${topic.join(" ")}`);
        assert.ok(docResult.stdout.length > 0, `Studio must document ${topic.join(" ")}`);
      }
      console.log("PASS documented board and issue diagnostics, run events and runner work/history commands");

      const overview = decodeMemoryResult(await client.callTool({ name: "studio_overview", arguments: {} }), "studio_overview");
      assert.equal(overview.ok, true, JSON.stringify(overview.checks));
      assert.equal(overview.checks.length, 6);
      console.log("PASS studio_overview identity/projects/issues/agents/runtimes/project-manager");
    }
    const e2eProjectName = process.env.NB_STUDIO_E2E_PROJECT_NAME || "Legal AI First";
    let e2eProjectId;
    let e2eRuntime;
    let availableProjectNames = [];
    for (const args of commands) {
      const command = args.join(" ");
      const payload = decodeToolResult(await client.callTool({ name: "run", arguments: { args } }), command);
      if (args[0] === "project" && args[1] === "list") {
        const projects = JSON.parse(payload.stdout).result?.data || [];
        availableProjectNames = projects.map((project) => project.name).filter(Boolean);
        e2eProjectId = projects.find((project) => project.name === e2eProjectName)?.id;
      }
      if (args[0] === "runtime" && args[1] === "list") {
        const data = JSON.parse(payload.stdout).result?.data;
        const runtimes = Array.isArray(data) ? data : Array.isArray(data?.rows) ? data.rows : [];
        const runtime = runtimes.find((row) => row?.id || row?.identifier || row?.name);
        e2eRuntime = runtime?.id || runtime?.identifier || runtime?.name;
      }
      console.log(`PASS ${command}`);
    }
    if (process.env.NB_STUDIO_E2E_MEMORY_ONLY === "1") console.log("SKIP live nb-studio CLI checks (memory-only mode)");
    await exerciseMemoryCrud(client, workspaceRoot);
    if (commands.length) {
      if (!e2eProjectId) {
        throw new Error(`Studio project "${e2eProjectName}" was not found; available projects: ${availableProjectNames.join(", ") || "none"}`);
      }
      const board = decodeMemoryResult(await client.callTool({
        name: "studio_task_board",
        arguments: { projectId: e2eProjectId, limit: 20 },
      }), "studio_task_board");
      assert.equal(board.ok, true);
      assert.ok(Number.isInteger(board.total) && board.total >= board.issues.length);
      assert.ok(board.counts && typeof board.counts === "object");
      assert.ok(board.issues.length > 0, "Legal AI First should have at least one visible board issue");
      const progress = decodeToolResult(await client.callTool({
        name: "studio_issue_progress",
        arguments: { issue: board.issues[0].identifier },
      }), "studio_issue_progress");
      const progressEnvelope = JSON.parse(progress.stdout);
      assert.equal(progressEnvelope.ok, true);
      assert.equal(typeof progressEnvelope.result?.data?.state, "string");
      console.log(`PASS concise task board (${board.total} rows) and progress for ${board.issues[0].identifier}`);

      const issueRuns = decodeToolResult(await client.callTool({
        name: "studio_issue_runs",
        arguments: { issue: board.issues[0].identifier, limit: 5 },
      }), "studio_issue_runs");
      const issueRunsEnvelope = JSON.parse(issueRuns.stdout);
      assert.equal(issueRunsEnvelope.ok, true, issueRunsEnvelope.error?.message || "issue runs failed");
      assert.ok(Array.isArray(issueRunsEnvelope.result?.data), "issue runs should return a data array");
      const firstRun = issueRunsEnvelope.result.data[0];
      if (firstRun?.id) {
        const events = decodeToolResult(await client.callTool({
          name: "studio_run_events",
          arguments: { run: firstRun.id, limit: 10 },
        }), "studio_run_events");
        const eventsEnvelope = JSON.parse(events.stdout);
        assert.equal(eventsEnvelope.ok, true, eventsEnvelope.error?.message || "run events failed");
        assert.ok(Array.isArray(eventsEnvelope.result?.data), "run events should return a data array");
        console.log(`PASS issue run history and transcript for ${board.issues[0].identifier}`);
      } else {
        console.log(`SKIP studio_run_events — ${board.issues[0].identifier} has no visible run`);
      }

      if (e2eRuntime) {
        for (const [name, args] of [
          ["studio_runtime_work", { runtime: e2eRuntime }],
          ["studio_runtime_runs", { runtime: e2eRuntime }],
        ]) {
          const result = decodeToolResult(await client.callTool({ name, arguments: args }), name);
          const envelope = JSON.parse(result.stdout);
          assert.equal(envelope.ok, true, envelope.error?.message || `${name} failed`);
          assert.ok(Array.isArray(envelope.result?.data), `${name} should return a data array`);
        }
        console.log(`PASS current work and recent runs for runner ${e2eRuntime}`);
      } else {
        console.log("SKIP runner work/history — Studio returned no visible runtime");
      }

      await exerciseKnowledgeCrud(client, e2eProjectId);
    }
    const parallelCommands = process.env.NB_STUDIO_E2E_MEMORY_ONLY === "1" ? [] : [
      ["whoami", "--json"],
      ["issue", "search", "--limit", "1", "--json"],
    ];
    const parallelResults = await Promise.all(
      parallelCommands.map((args) => client.callTool({ name: "run", arguments: { args } })),
    );
    parallelResults.forEach((result, index) => {
      decodeToolResult(result, `parallel ${parallelCommands[index].join(" ")}`);
    });
    if (parallelCommands.length) console.log(`PASS ${parallelCommands.length} concurrent read-only CLI requests`);
    console.log(`E2E PASS — ${tools.length} MCP tools, ${commands.length + parallelCommands.length} read-only CLI requests and memory CRUD`);
  } finally {
    await client.close();
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`E2E FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
