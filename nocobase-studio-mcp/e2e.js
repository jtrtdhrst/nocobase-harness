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
    throw new Error(`${command}: exit ${payload.exitCode}${payload.stderr ? `: ${payload.stderr}` : ""}`);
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
      "project_memory_list",
      "project_memory_read",
      "project_memory_create",
      "project_memory_update",
      "project_memory_delete",
    ]);

    const commands = process.env.NB_STUDIO_E2E_MEMORY_ONLY === "1" ? [] : [
      ["--version"],
      ["whoami", "--json"],
      ["memory", "list", "--json"],
      ["project", "list", "--json"],
      ["issue", "search", "--limit", "1", "--json"],
    ];
    for (const args of commands) {
      const command = args.join(" ");
      decodeToolResult(await client.callTool({ name: "run", arguments: { args } }), command);
      console.log(`PASS ${command}`);
    }
    if (process.env.NB_STUDIO_E2E_MEMORY_ONLY === "1") console.log("SKIP live nb-studio CLI checks (memory-only mode)");
    await exerciseMemoryCrud(client, workspaceRoot);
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
