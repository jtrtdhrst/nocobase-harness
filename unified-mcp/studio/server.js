const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { CallToolRequestSchema, ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const DEFAULT_NB_STUDIO_PATH = "/home/milos/.local/bin/nb-studio";
const DEFAULT_TIMEOUT_MS = 60_000;
const OVERVIEW_COMMAND_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_ARGS = 128;
const MAX_ARG_LENGTH = 8_192;
const MAX_MEMORY_BYTES = 16 * 1024;
const MAX_KNOWLEDGE_BYTES = 16 * 1024;
const MEMORY_WARNING_BYTES = 4 * 1024;
const MAX_MEMORY_FILES = 50;
const MEMORY_WARNING_COUNT = 45;
const MEMORY_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256 = /^[a-f0-9]{64}$/;
const memoryLocks = new Map();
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
  if (!input || typeof input !== "object" || Array.isArray(input) || !Array.isArray(input.args)) {
    return { error: "args must be an array of strings" };
  }
  if (Object.keys(input).some((key) => key !== "args" && key !== "timeout")) {
    return { error: "only args and timeout arguments are supported" };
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

function isTimedOut(error) {
  return error?.code === "ETIMEDOUT" || (error?.killed === true && Boolean(error?.signal));
}

function normalizeExitCode(error) {
  if (isTimedOut(error)) return 124;
  const code = error?.code;
  return Number.isInteger(code) && code >= 0 && code <= 255 ? code : 1;
}

function textResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

async function withMemoryLock(key, operation) {
  const previous = memoryLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const queued = previous.then(() => current);
  memoryLocks.set(key, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (memoryLocks.get(key) === queued) memoryLocks.delete(key);
  }
}

function toolError(code, message, details) {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: { code, message, ...(details ? { details } : {}) } }, null, 2) }],
  };
}

function isWithin(directory, target) {
  const relative = path.relative(directory, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function memoryWarnings(memoryCount, bytes) {
  const warnings = [];
  if (memoryCount >= MEMORY_WARNING_COUNT) warnings.push(`repository has ${memoryCount} memories; tidy up before exceeding ${MAX_MEMORY_FILES}`);
  if (bytes > MEMORY_WARNING_BYTES) warnings.push("memory is over 4 KB; consider splitting or moving detail to docs");
  return warnings;
}

function parseFrontMatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { error: "memory content must start with YAML front matter delimited by ---" };
  const values = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^(name|description|type|modified):\s*(.*?)\s*$/);
    if (!field) continue;
    let value = field[2];
    if (value.length >= 2 && ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    values[field[1]] = value;
  }
  for (const key of ["name", "description", "type", "modified"]) {
    if (!values[key]) return { error: `memory front matter is missing ${key}` };
  }
  if (values.description.length > 200) return { error: "memory description must be at most 200 characters" };
  if (!["feedback", "project", "reference"].includes(values.type)) {
    return { error: "memory type must be feedback, project, or reference" };
  }
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(values.modified) ? new Date(`${values.modified}T00:00:00Z`) : null;
  if (!parsedDate || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== values.modified) {
    return { error: "memory modified must be a date in YYYY-MM-DD format" };
  }
  return { values };
}

function validateMemoryContent(content) {
  if (typeof content !== "string" || content.includes("\0")) return { error: "content must be a UTF-8 string without NUL bytes" };
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_MEMORY_BYTES) return { error: `memory content must be at most ${MAX_MEMORY_BYTES} bytes` };
  const parsed = parseFrontMatter(content);
  if (parsed.error) return parsed;
  if (!content.slice(content.indexOf("\n---", 4) + 4).trim()) return { error: "memory content must include a non-empty body" };
  return { bytes, values: parsed.values };
}

function validateMemoryInput(name, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "arguments must be an object" };
  const allowed = name === "project_memory_list" ? ["repoPath"] : ["repoPath", "slug"];
  if (["project_memory_create", "project_memory_update"].includes(name)) allowed.push("content");
  if (["project_memory_update", "project_memory_delete"].includes(name)) allowed.push("expectedSha256");
  if (Object.keys(input).some((key) => !allowed.includes(key))) return { error: `only ${allowed.join(", ")} arguments are supported` };
  if (input.repoPath !== undefined && (typeof input.repoPath !== "string" || input.repoPath.includes("\0"))) {
    return { error: "repoPath must be a path string without NUL bytes" };
  }
  if (name !== "project_memory_list" && (typeof input.slug !== "string" || !MEMORY_SLUG.test(input.slug))) {
    return { error: "slug must use lowercase letters, digits, and single hyphens" };
  }
  if (["project_memory_create", "project_memory_update"].includes(name)) {
    const validation = validateMemoryContent(input.content);
    if (validation.error) return validation;
  }
  if (["project_memory_update", "project_memory_delete"].includes(name) &&
      (typeof input.expectedSha256 !== "string" || !SHA256.test(input.expectedSha256))) {
    return { error: "expectedSha256 must be the 64-character hash returned by project_memory_read or project_memory_list" };
  }
  return { input };
}

function execFileText(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { ...options, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve(stdout.trim());
    });
  });
}

async function gitOutput(repoRoot, args) {
  return execFileText("git", args, { cwd: repoRoot, timeout: 10_000, maxBuffer: 1024 * 1024 });
}

async function resolveMemoryRepository(input, env, cwd) {
  const workspaceRoot = await fs.realpath(env.NB_STUDIO_MEMORY_WORKSPACE_ROOT || cwd);
  const requestedPath = path.resolve(workspaceRoot, input.repoPath || ".");
  if (!isWithin(workspaceRoot, requestedPath)) throw Object.assign(new Error("repoPath must stay inside NB_STUDIO_MEMORY_WORKSPACE_ROOT"), { code: "MEMORY_PATH_OUTSIDE_WORKSPACE" });
  let repoRoot;
  try {
    repoRoot = await fs.realpath(await gitOutput(requestedPath, ["rev-parse", "--show-toplevel"]));
  } catch {
    throw Object.assign(new Error("repoPath must point inside a Git working tree"), { code: "MEMORY_NOT_A_GIT_REPOSITORY" });
  }
  if (!isWithin(workspaceRoot, repoRoot)) throw Object.assign(new Error("Git repository resolves outside NB_STUDIO_MEMORY_WORKSPACE_ROOT"), { code: "MEMORY_PATH_OUTSIDE_WORKSPACE" });
  const branch = await gitOutput(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
  let defaultBranch = env.NB_STUDIO_MEMORY_DEFAULT_BRANCH;
  if (!defaultBranch) {
    const remoteHead = await gitOutput(repoRoot, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).catch(() => "");
    if (remoteHead.startsWith("refs/remotes/origin/")) defaultBranch = remoteHead.slice("refs/remotes/origin/".length);
  }
  return { workspaceRoot, repoRoot, branch, defaultBranch };
}

async function memoryDirectory(repoRoot, create = false) {
  const studioDirectory = path.join(repoRoot, ".nb-studio");
  const directory = path.join(studioDirectory, "memory");
  if (create) {
    try {
      await fs.mkdir(studioDirectory);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  for (const target of [studioDirectory]) {
    try {
      const info = await fs.lstat(target);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw Object.assign(new Error(`${path.relative(repoRoot, target)} must be a regular directory`), { code: "MEMORY_INVALID_DIRECTORY" });
      }
    } catch (error) {
      if (error.code === "ENOENT" && !create) return null;
      throw error;
    }
  }
  if (create) {
    try {
      await fs.mkdir(directory);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  try {
    const info = await fs.lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw Object.assign(new Error(".nb-studio/memory must be a regular directory"), { code: "MEMORY_INVALID_DIRECTORY" });
    }
  } catch (error) {
    if (error.code === "ENOENT" && !create) return null;
    throw error;
  }
  const realDirectory = await fs.realpath(directory);
  if (!isWithin(repoRoot, realDirectory)) throw Object.assign(new Error("memory directory resolves outside the repository"), { code: "MEMORY_PATH_OUTSIDE_REPOSITORY" });
  return directory;
}

async function ensureWritableBranch(repository) {
  if (!repository.branch) throw Object.assign(new Error("memory writes require a named Git branch; detached HEAD is not allowed"), { code: "MEMORY_DETACHED_HEAD" });
  if (!repository.defaultBranch) {
    throw Object.assign(new Error("cannot verify the default branch; set NB_STUDIO_MEMORY_DEFAULT_BRANCH or configure origin/HEAD"), { code: "MEMORY_DEFAULT_BRANCH_UNKNOWN" });
  }
  if (repository.branch === repository.defaultBranch) {
    throw Object.assign(new Error(`memory writes are only allowed on a task or feature branch, not ${repository.defaultBranch}`), { code: "MEMORY_DEFAULT_BRANCH_PROTECTED" });
  }
}

async function readMemoryFile(repoRoot, slug) {
  const directory = await memoryDirectory(repoRoot);
  if (!directory) throw Object.assign(new Error(`memory ${slug} was not found`), { code: "MEMORY_NOT_FOUND" });
  const file = path.join(directory, `${slug}.md`);
  let info;
  try {
    info = await fs.lstat(file);
  } catch (error) {
    if (error.code === "ENOENT") throw Object.assign(new Error(`memory ${slug} was not found`), { code: "MEMORY_NOT_FOUND" });
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) throw Object.assign(new Error("memory entry must be a regular file"), { code: "MEMORY_INVALID_FILE" });
  const content = await fs.readFile(file, "utf8");
  return { file, content, sha256: sha256(content), bytes: Buffer.byteLength(content, "utf8") };
}

async function listMemoryFiles(repoRoot) {
  const directory = await memoryDirectory(repoRoot);
  if (!directory) return [];
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith(".md")).sort((a, b) => a.name.localeCompare(b.name))) {
    const slug = entry.name.slice(0, -3);
    if (!MEMORY_SLUG.test(slug)) continue;
    const memory = await readMemoryFile(repoRoot, slug);
    files.push({ slug, path: path.posix.join(".nb-studio/memory", entry.name), sha256: memory.sha256, bytes: memory.bytes });
  }
  return files;
}

async function callProjectMemoryTool(name, input, env, cwd) {
  if (!["project_memory_list", "project_memory_read", "project_memory_create", "project_memory_update", "project_memory_delete"].includes(name)) {
    return toolError("UNKNOWN_TOOL", "unknown project memory tool");
  }
  const parsed = validateMemoryInput(name, input);
  if (parsed.error) return toolError("INVALID_ARGUMENT", parsed.error);
  try {
    const repository = await resolveMemoryRepository(input, env, cwd);
    return await withMemoryLock(repository.repoRoot, async () => {
      const prefix = { repositoryRoot: repository.repoRoot, branch: repository.branch || null };
      if (name === "project_memory_list") {
        const memories = await listMemoryFiles(repository.repoRoot);
        return textResult({ ok: true, ...prefix, memories, warnings: memoryWarnings(memories.length, 0) });
      }
      if (name === "project_memory_read") {
        const memory = await readMemoryFile(repository.repoRoot, input.slug);
        return textResult({ ok: true, ...prefix, path: path.posix.join(".nb-studio/memory", `${input.slug}.md`), ...memory });
      }

      await ensureWritableBranch(repository);
      const memory = name === "project_memory_create" ? null : await readMemoryFile(repository.repoRoot, input.slug);
      if (name === "project_memory_create" && memory === null) {
        const current = await listMemoryFiles(repository.repoRoot);
        if (current.length >= MAX_MEMORY_FILES) throw Object.assign(new Error(`repository already has ${MAX_MEMORY_FILES} memories`), { code: "MEMORY_LIMIT_REACHED" });
      }
      if (name !== "project_memory_create" && memory.sha256 !== input.expectedSha256) {
        throw Object.assign(new Error("memory changed since it was read; read it again before updating or deleting"), { code: "MEMORY_CONTENT_CONFLICT" });
      }
      if (name === "project_memory_create") {
        const directory = await memoryDirectory(repository.repoRoot, true);
        const file = path.join(directory, `${input.slug}.md`);
        const content = validateMemoryContent(input.content);
        try {
          await fs.writeFile(file, input.content, { encoding: "utf8", flag: "wx" });
        } catch (error) {
          if (error.code === "EEXIST") throw Object.assign(new Error(`memory ${input.slug} already exists`), { code: "MEMORY_ALREADY_EXISTS" });
          throw error;
        }
        const memoryCount = (await listMemoryFiles(repository.repoRoot)).length;
        return textResult({ ok: true, operation: "created", ...prefix, path: path.posix.join(".nb-studio/memory", `${input.slug}.md`), sha256: sha256(input.content), bytes: content.bytes, warnings: memoryWarnings(memoryCount, content.bytes) });
      }
      if (name === "project_memory_update") {
        const content = validateMemoryContent(input.content);
        const temporary = `${memory.file}.${randomUUID()}.tmp`;
        try {
          await fs.writeFile(temporary, input.content, { encoding: "utf8", flag: "wx" });
          await fs.rename(temporary, memory.file);
        } finally {
          await fs.rm(temporary, { force: true });
        }
        const memoryCount = (await listMemoryFiles(repository.repoRoot)).length;
        return textResult({ ok: true, operation: "updated", ...prefix, path: path.posix.join(".nb-studio/memory", `${input.slug}.md`), sha256: sha256(input.content), bytes: content.bytes, warnings: memoryWarnings(memoryCount, content.bytes) });
      }
      await fs.unlink(memory.file);
      return textResult({ ok: true, operation: "deleted", ...prefix, path: path.posix.join(".nb-studio/memory", `${input.slug}.md`) });
    });
  } catch (error) {
    return toolError(error.code || "MEMORY_OPERATION_FAILED", error instanceof Error ? error.message : String(error));
  }
}

function memoryToolDefinitions() {
  const repoPath = { type: "string", description: "Repository path inside NB_STUDIO_MEMORY_WORKSPACE_ROOT; defaults to the MCP process working directory." };
  const slug = { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", description: "Memory filename without .md." };
  const hash = { type: "string", pattern: "^[a-f0-9]{64}$", description: "The sha256 returned by project_memory_read or project_memory_list, used to reject stale writes." };
  return [
    { name: "project_memory_list", title: "List project memories", description: "List .nb-studio/memory/*.md in the current repository worktree, including branch and content hashes.", inputSchema: { type: "object", properties: { repoPath }, additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
    { name: "project_memory_read", title: "Read a project memory", description: "Read one memory file from the current repository worktree. Use this to read staged or unmerged task-branch memories.", inputSchema: { type: "object", properties: { repoPath, slug }, required: ["slug"], additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
    { name: "project_memory_create", title: "Add a project memory", description: "Create one validated .nb-studio/memory/<slug>.md file in the current non-default Git branch. The file remains in the task branch for normal commit and PR review.", inputSchema: { type: "object", properties: { repoPath, slug, content: { type: "string", description: "Markdown with name, description, type, and modified YAML front matter; maximum 16 KB." } }, required: ["slug", "content"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
    { name: "project_memory_update", title: "Edit a project memory", description: "Replace one memory file on the current non-default Git branch. Requires the hash returned by project_memory_read or project_memory_list, so stale edits are rejected.", inputSchema: { type: "object", properties: { repoPath, slug, expectedSha256: hash, content: { type: "string", description: "Replacement Markdown; maximum 16 KB." } }, required: ["slug", "expectedSha256", "content"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
    { name: "project_memory_delete", title: "Delete a project memory", description: "Delete one memory file from the current non-default Git branch. Requires the current content hash, and the deletion remains subject to normal commit and PR review.", inputSchema: { type: "object", properties: { repoPath, slug, expectedSha256: hash }, required: ["slug", "expectedSha256"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } },
  ];
}

function validateKnowledgeInput(name, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "arguments must be an object" };
  const allowedByTool = {
    knowledge_list: ["projectId"],
    knowledge_read: ["docId", "projectId", "version"],
    knowledge_create: ["scope", "projectId", "kind", "title", "slug", "summary", "content"],
    knowledge_update: ["docId", "expectedVersion", "title", "summary", "content", "note"],
    knowledge_delete: ["docId"],
    knowledge_restore: ["docId"],
  };
  const allowed = allowedByTool[name];
  if (!allowed) return { error: "unknown knowledge tool" };
  if (Object.keys(input).some((key) => !allowed.includes(key))) return { error: `only ${allowed.join(", ")} arguments are supported` };
  const identifier = (value) => typeof value === "string" && value.length > 0 && value.length <= 200 && !value.includes("\0");
  if (input.projectId !== undefined && !identifier(input.projectId)) return { error: "projectId must be a non-empty string without NUL bytes" };
  if (input.docId !== undefined && !identifier(input.docId)) return { error: "docId must be a non-empty string without NUL bytes" };
  if (["knowledge_read", "knowledge_update", "knowledge_delete", "knowledge_restore"].includes(name) && !identifier(input.docId)) {
    return { error: "docId is required" };
  }
  if (name === "knowledge_read" && input.version !== undefined && (!Number.isInteger(input.version) || input.version < 1)) {
    return { error: "version must be a positive integer" };
  }
  if (name === "knowledge_update" && (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1)) {
    return { error: "expectedVersion must be a positive integer from the last read" };
  }
  if (name === "knowledge_create") {
    if (!["project", "system"].includes(input.scope)) return { error: "scope must be project or system" };
    if (input.scope === "project" && !identifier(input.projectId)) return { error: "projectId is required for project knowledge" };
    if (input.scope === "system" && input.projectId !== undefined) return { error: "projectId is not used for system knowledge" };
    if (input.kind !== undefined && !["article", "folder"].includes(input.kind)) return { error: "kind must be article or folder" };
    if (typeof input.title !== "string" || !input.title.trim() || input.title.length > 200 || input.title.includes("\0")) {
      return { error: "title must be a non-empty string of at most 200 characters" };
    }
    if (input.slug !== undefined && (typeof input.slug !== "string" || !MEMORY_SLUG.test(input.slug))) return { error: "slug must use lowercase letters, digits, and single hyphens" };
    if (input.summary !== undefined && (typeof input.summary !== "string" || input.summary.length > 1_000 || input.summary.includes("\0"))) {
      return { error: "summary must be at most 1000 characters without NUL bytes" };
    }
    if ((input.kind || "article") === "article" && typeof input.content !== "string") return { error: "content is required for an article" };
    if ((input.kind || "article") === "folder" && input.content !== undefined) return { error: "folders do not accept content" };
  }
  if (name === "knowledge_update") {
    if (![input.title, input.summary, input.content, input.note].some((value) => value !== undefined)) return { error: "at least one of title, summary, content or note is required" };
    if (input.title !== undefined && (typeof input.title !== "string" || !input.title.trim() || input.title.length > 200 || input.title.includes("\0"))) {
      return { error: "title must be a non-empty string of at most 200 characters" };
    }
    if (input.summary !== undefined && (typeof input.summary !== "string" || input.summary.length > 1_000 || input.summary.includes("\0"))) {
      return { error: "summary must be at most 1000 characters without NUL bytes" };
    }
    for (const key of ["content", "note"]) {
      if (input[key] !== undefined && (typeof input[key] !== "string" || input[key].includes("\0"))) return { error: `${key} must be a string without NUL bytes` };
    }
    if (input.content !== undefined && Buffer.byteLength(input.content, "utf8") > MAX_KNOWLEDGE_BYTES) {
      return { error: `content must be at most ${MAX_KNOWLEDGE_BYTES} bytes` };
    }
  }
  if (name === "knowledge_create" && input.content !== undefined &&
      (input.content.includes("\0") || Buffer.byteLength(input.content, "utf8") > MAX_KNOWLEDGE_BYTES)) {
    return { error: `content must be a string without NUL bytes and at most ${MAX_KNOWLEDGE_BYTES} bytes` };
  }
  return { input };
}

function buildKnowledgeArgs(name, input) {
  const args = ["kb"];
  if (name === "knowledge_list") {
    args.push("list");
    if (input.projectId) args.push("--project", input.projectId);
  } else if (name === "knowledge_read") {
    args.push("read", input.docId);
    if (input.projectId) args.push("--project", input.projectId);
    if (input.version !== undefined) args.push("--version", String(input.version));
  } else if (name === "knowledge_create") {
    args.push("doc", "create", "--scope", input.scope, "--kind", input.kind || "article", "--title", input.title);
    if (input.scope === "project") args.push("--owner", input.projectId);
    for (const key of ["slug", "summary", "content"]) {
      if (input[key] !== undefined) args.push(`--${key}`, input[key]);
    }
  } else if (name === "knowledge_update") {
    args.push("doc", "update", input.docId, "--expected-version", String(input.expectedVersion));
    for (const key of ["title", "summary", "content", "note"]) {
      if (input[key] !== undefined) args.push(`--${key}`, input[key]);
    }
  } else if (name === "knowledge_delete") {
    args.push("doc", "archive", input.docId, "--yes");
  } else if (name === "knowledge_restore") {
    args.push("doc", "restore", input.docId);
  }
  args.push("--json");
  return args;
}

function knowledgeToolDefinitions() {
  const projectId = { type: "string", description: "NocoBase Studio project id; pass this to scope list/read to include project documents." };
  const docId = { type: "string", description: "Knowledge document id returned by knowledge_list or knowledge_create." };
  return [
    { name: "knowledge_list", title: "List knowledge documents", description: "List system knowledge and, when projectId is supplied, that project's knowledge documents.", inputSchema: { type: "object", properties: { projectId }, additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
    { name: "knowledge_read", title: "Read a knowledge document", description: "Read the latest or a selected version of one Knowledge document through nb-studio.", inputSchema: { type: "object", properties: { docId, projectId, version: { type: "integer", minimum: 1 } }, required: ["docId"], additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
    { name: "knowledge_create", title: "Create a knowledge document", description: "Create an article or folder in project or system Knowledge. Project scope requires projectId; articles require Markdown content.", inputSchema: { type: "object", properties: { scope: { type: "string", enum: ["project", "system"] }, projectId, kind: { type: "string", enum: ["article", "folder"] }, title: { type: "string" }, slug: { type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }, summary: { type: "string" }, content: { type: "string", description: "Markdown for an article, maximum 16 KB." } }, required: ["scope", "title"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
    { name: "knowledge_update", title: "Edit a knowledge document", description: "Save a new version of a Knowledge document using expectedVersion from its latest read; stale edits are rejected by NocoBase Studio.", inputSchema: { type: "object", properties: { docId, expectedVersion: { type: "integer", minimum: 1 }, title: { type: "string" }, summary: { type: "string" }, content: { type: "string", description: "Replacement Markdown, maximum 16 KB." }, note: { type: "string" } }, required: ["docId", "expectedVersion"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
    { name: "knowledge_delete", title: "Archive a knowledge document", description: "Remove a document from the active Knowledge tree and search. NocoBase Studio exposes archive, not permanent deletion; an editor can restore it with knowledge_restore.", inputSchema: { type: "object", properties: { docId }, required: ["docId"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } },
    { name: "knowledge_restore", title: "Restore a knowledge document", description: "Restore an archived Knowledge document to the active tree.", inputSchema: { type: "object", properties: { docId }, required: ["docId"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
  ];
}

function validateIssueInput(name, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "arguments must be an object" };
  const allowedByTool = {
    issue_search: ["project", "status", "owner", "executor", "label", "parent", "q", "deleted", "orderBy", "limit", "pageToken", "issueIds", "involvesUserId"],
    issue_get: ["issue"],
    issue_create: ["title", "description", "project", "status", "priority", "owner", "executor", "parent", "stage", "startDate", "dueDate", "label", "blockedBy", "attachmentIds", "projectSetup"],
    issue_update: ["issue", "title", "description", "status", "priority", "owner", "executor", "parent", "stage", "project", "startDate", "dueDate", "label", "needsYou", "next", "acceptance"],
    issue_comment_add: ["issue", "content", "replyTo"],
    issue_comment_list: ["issue", "limit", "pageToken"],
    issue_status_list: [],
  };
  const allowed = allowedByTool[name];
  if (!allowed) return { error: "unknown issue tool" };
  if (Object.keys(input).some((key) => !allowed.includes(key))) return { error: `only ${allowed.join(", ")} arguments are supported` };
  const str = (v, max = 200000) => typeof v === "string" && v.length > 0 && v.length <= max && !v.includes("\0");
  const optStr = (k, max) => input[k] === undefined || str(input[k], max);
  const reqStr = (k, max) => str(input[k], max);
  const strArr = (k) => input[k] === undefined || (Array.isArray(input[k]) && input[k].every((v) => str(v, 200)));
  for (const k of ["issue","project","status","priority","owner","executor","parent","q","orderBy","pageToken","issueIds","involvesUserId","title","replyTo","startDate","dueDate"]) {
    if (!optStr(k, 2000)) return { error: `${k} must be a string without NUL bytes` };
  }
  for (const k of ["description","content","needsYou","next","acceptance"]) {
    if (!optStr(k, 200000)) return { error: `${k} must be a string without NUL bytes` };
  }
  if (["issue_get","issue_update","issue_comment_add","issue_comment_list"].includes(name) && !reqStr("issue", 200)) return { error: "issue is required" };
  if (name === "issue_create" && !reqStr("project", 200)) return { error: "project is required" };
  if (name === "issue_create" && !reqStr("title", 500)) return { error: "title is required" };
  if (name === "issue_comment_add" && !reqStr("content", 200000)) return { error: "content is required" };
  if (!strArr("label") || !strArr("blockedBy") || !strArr("attachmentIds")) return { error: "label/blockedBy/attachmentIds must be string arrays" };
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) return { error: "limit must be an integer between 1 and 100" };
  if (input.deleted !== undefined && typeof input.deleted !== "boolean") return { error: "deleted must be a boolean" };
  if (input.projectSetup !== undefined && typeof input.projectSetup !== "boolean") return { error: "projectSetup must be a boolean" };
  if (input.stage !== undefined && (!Number.isInteger(input.stage) || input.stage < 0)) return { error: "stage must be a non-negative integer" };
  if (input.executor !== undefined && typeof input.executor !== "string" && !(input.executor && typeof input.executor === "object" && !Array.isArray(input.executor))) return { error: "executor must be a string or object" };
  return { input };
}

function buildIssueArgs(name, input) {
  const args = ["issue"];
  const push = (flag, value) => { if (value !== undefined && value !== null && value !== "") args.push(flag, String(value)); };
  const pushArr = (flag, values) => { if (Array.isArray(values)) for (const v of values) args.push(flag, String(v)); };
  if (name === "issue_search") {
    args.push("search");
    push("--project", input.project); push("--status", input.status); push("--owner", input.owner);
    push("--executor", input.executor); push("--label", input.label); push("--parent", input.parent);
    push("--q", input.q); push("--order-by", input.orderBy); push("--limit", input.limit);
    push("--page-token", input.pageToken); push("--issue-ids", input.issueIds); push("--involves-user-id", input.involvesUserId);
    if (input.deleted === true) args.push("--deleted");
  } else if (name === "issue_get") {
    args.push("get", input.issue);
  } else if (name === "issue_create") {
    args.push("create");
    push("--title", input.title); push("--description", input.description); push("--project", input.project);
    push("--status", input.status); push("--priority", input.priority); push("--owner", input.owner);
    if (typeof input.executor === "string") push("--executor", input.executor);
    else if (input.executor && typeof input.executor === "object") args.push("--executor", JSON.stringify(input.executor));
    push("--parent", input.parent); push("--stage", input.stage); push("--start-date", input.startDate); push("--due-date", input.dueDate);
    pushArr("--label", input.label); pushArr("--blocked-by", input.blockedBy); pushArr("--attachment-ids", input.attachmentIds);
    if (input.projectSetup === true) args.push("--project-setup");
  } else if (name === "issue_update") {
    args.push("update", input.issue);
    push("--title", input.title); push("--description", input.description); push("--status", input.status);
    push("--priority", input.priority); push("--owner", input.owner);
    if (typeof input.executor === "string") push("--executor", input.executor);
    else if (input.executor && typeof input.executor === "object") args.push("--executor", JSON.stringify(input.executor));
    push("--parent", input.parent); push("--stage", input.stage); push("--project", input.project);
    push("--start-date", input.startDate); push("--due-date", input.dueDate); push("--needs-you", input.needsYou);
    push("--next", input.next); push("--acceptance", input.acceptance); pushArr("--label", input.label);
  } else if (name === "issue_comment_add") {
    args.push("comment", "add", input.issue); push("--content", input.content); push("--reply-to", input.replyTo);
  } else if (name === "issue_comment_list") {
    args.push("comment", "list", input.issue); push("--limit", input.limit); push("--page-token", input.pageToken);
  } else if (name === "issue_status_list") {
    args.push("status", "list");
  }
  args.push("--json");
  return args;
}

function issueToolDefinitions() {
  const issue = { type: "string", description: "Issue id or identifier (e.g. PM-12)." };
  return [
    { name: "issue_search", title: "Search issues", description: "List/search NocoBase Studio issues. Supports project/status/owner/q filters and pagination.", inputSchema: { type: "object", properties: { project: { type: "string" }, status: { type: "string" }, owner: { type: "string" }, executor: { type: "string" }, label: { type: "string" }, parent: { type: "string" }, q: { type: "string" }, deleted: { type: "boolean" }, orderBy: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 }, pageToken: { type: "string" }, issueIds: { type: "string" }, involvesUserId: { type: "string" } }, additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
    { name: "issue_get", title: "Get issue", description: "Get one NocoBase Studio issue by id or identifier.", inputSchema: { type: "object", properties: { issue }, required: ["issue"], additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
    { name: "issue_create", title: "Create issue", description: "Create a NocoBase Studio issue (task). Requires project and title.", inputSchema: { type: "object", properties: { title: { type: "string" }, description: { type: "string" }, project: { type: "string" }, status: { type: "string" }, priority: { type: "string", enum: ["urgent","high","medium","low","none"] }, owner: { type: "string" }, executor: {}, parent: { type: "string" }, stage: { type: "integer" }, startDate: { type: "string" }, dueDate: { type: "string" }, label: { type: "array", items: { type: "string" } }, blockedBy: { type: "array", items: { type: "string" } }, attachmentIds: { type: "array", items: { type: "string" } }, projectSetup: { type: "boolean" } }, required: ["project","title"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
    { name: "issue_update", title: "Update issue", description: "Update/edit a NocoBase Studio issue (status, title, description, owner, etc.).", inputSchema: { type: "object", properties: { issue, title: { type: "string" }, description: { type: "string" }, status: { type: "string" }, priority: { type: "string", enum: ["urgent","high","medium","low","none"] }, owner: { type: "string" }, executor: {}, parent: { type: "string" }, stage: { type: "integer" }, project: { type: "string" }, startDate: { type: "string" }, dueDate: { type: "string" }, label: { type: "array", items: { type: "string" } }, needsYou: { type: "string" }, next: { type: "string" }, acceptance: { type: "string" } }, required: ["issue"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
    { name: "issue_comment_add", title: "Add issue comment", description: "Add a Markdown comment to a NocoBase Studio issue.", inputSchema: { type: "object", properties: { issue, content: { type: "string", description: "Markdown comment content." }, replyTo: { type: "string", description: "Optional comment id to reply to." } }, required: ["issue","content"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
    { name: "issue_comment_list", title: "List issue comments", description: "List comments on a NocoBase Studio issue.", inputSchema: { type: "object", properties: { issue, limit: { type: "integer", minimum: 1, maximum: 100 }, pageToken: { type: "string" } }, required: ["issue"], additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
    { name: "issue_status_list", title: "List issue statuses", description: "List available NocoBase Studio issue statuses.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  ];
}

function validateStudioDocsInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "arguments must be an object" };
  if (Object.keys(input).some((key) => key !== "topic")) return { error: "only topic is supported" };
  if (input.topic === undefined) return { topic: [] };
  if (!Array.isArray(input.topic) || input.topic.length > 8 || input.topic.some((part) =>
    typeof part !== "string" || part.length > 128 || !/^[a-z0-9][a-z0-9-]*$/i.test(part))) {
    return { error: "topic must be an array of at most 8 command words using letters, digits and hyphens" };
  }
  return { topic: input.topic };
}

const TASK_STATUS_KEYS = new Set(["backlog", "in_progress", "blocked", "in_review", "done", "cancelled"]);

function validateStudioTaskBoardInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "arguments must be an object" };
  if (Object.keys(input).some((key) => !["projectId", "statuses", "limit"].includes(key))) return { error: "only projectId, statuses and limit arguments are supported" };
  if (typeof input.projectId !== "string" || !input.projectId.trim() || input.projectId.length > 200 || input.projectId.includes("\0")) {
    return { error: "projectId must be a non-empty string of at most 200 characters without NUL bytes" };
  }
  if (input.statuses !== undefined &&
      (!Array.isArray(input.statuses) || input.statuses.length > TASK_STATUS_KEYS.size ||
       input.statuses.some((status) => typeof status !== "string" || !TASK_STATUS_KEYS.has(status)) ||
       new Set(input.statuses).size !== input.statuses.length)) {
    return { error: "statuses must be a unique array of supported issue statuses" };
  }
  const limit = input.limit === undefined ? 50 : input.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { error: "limit must be an integer from 1 to 100" };
  return { input: { projectId: input.projectId.trim(), statuses: input.statuses, limit } };
}

function compactText(value, limit = 500) {
  if (typeof value !== "string" || !value.trim()) return null;
  const normalized = value.trim();
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}

function summarizeTaskBoardRow(row) {
  const issue = row?.issue || {};
  const run = row?.run;
  const queue = row?.queue;
  const waiting = row?.waiting;
  const blockedBy = row?.blockedBy;
  return {
    id: issue.id || null,
    identifier: issue.identifier || null,
    title: compactText(issue.title, 240),
    status: issue.statusKey || null,
    state: row?.state || null,
    priority: issue.priority || null,
    owner: issue.owner?.name || null,
    executor: issue.executorName || null,
    blockedBy: blockedBy && typeof blockedBy === "object" ? {
      identifier: blockedBy.identifier || null,
      title: compactText(blockedBy.title, 240),
      reason: compactText(blockedBy.reason, 300),
    } : blockedBy || null,
    waiting: waiting ? {
      kind: waiting.kind || null,
      since: waiting.since || null,
      viewerDecides: Boolean(waiting.viewerDecides),
      waitingFor: (Array.isArray(waiting.waitingFor) ? waiting.waitingFor : []).map((person) => person?.name).filter(Boolean).slice(0, 20),
      detail: compactText(waiting.detail, 400),
    } : null,
    queue: queue ? {
      reason: queue.reason || null,
      position: Number.isInteger(queue.position) ? queue.position : null,
      agentPosition: Number.isInteger(queue.agentPosition) ? queue.agentPosition : null,
      until: queue.until || null,
      tool: queue.tool || null,
      missing: (Array.isArray(queue.missing) ? queue.missing : []).slice(0, 20),
      detail: compactText(queue.detail, 400),
    } : null,
    run: run ? {
      id: run.id || null,
      status: run.status || null,
      runner: run.runnerName || null,
      since: run.since || null,
      lastActivityAt: run.lastActivity?.at || null,
      attempt: run.attempt ?? null,
      maxAttempts: run.maxAttempts ?? null,
    } : null,
    idle: row?.idle ? {
      reason: row.idle.reason || null,
      since: row.idle.since || null,
      detail: compactText(row.idle.detail, 400),
    } : null,
    needsYou: compactText(issue.needsYou, 500),
    next: compactText(issue.next, 500),
    updatedAt: issue.updatedAt || null,
  };
}

async function studioTaskBoard(runCli, input) {
  const result = await runCli(["board", "get", "--project", input.projectId, "--json"], DEFAULT_TIMEOUT_MS);
  let processResult;
  try {
    processResult = JSON.parse(result.content?.find((item) => item.type === "text")?.text || "{}");
  } catch {
    return toolError("INVALID_PROCESS_RESULT", "NocoBase Studio returned an invalid process result");
  }
  if (processResult.exitCode !== 0) {
    return toolError("STUDIO_COMMAND_FAILED", "nb-studio board get failed", {
      exitCode: processResult.exitCode,
      signal: processResult.signal || null,
      timedOut: Boolean(processResult.timedOut),
      stderr: processResult.stderr || "",
    });
  }
  let envelope;
  try {
    envelope = JSON.parse(processResult.stdout || "");
  } catch {
    return toolError("INVALID_STUDIO_RESPONSE", "nb-studio board get returned invalid JSON");
  }
  if (!envelope || envelope.ok !== true) {
    return toolError(envelope?.error?.code || "STUDIO_COMMAND_FAILED", envelope?.error?.message || "nb-studio board get failed");
  }
  const rows = envelope.result?.data?.rows;
  if (!Array.isArray(rows)) return toolError("INVALID_STUDIO_RESPONSE", "nb-studio board get did not return issue rows");
  const counts = {};
  for (const row of rows) {
    const status = row?.issue?.statusKey || "unknown";
    counts[status] = (counts[status] || 0) + 1;
  }
  const matchingRows = input.statuses ? rows.filter((row) => input.statuses.includes(row?.issue?.statusKey)) : rows;
  return textResult({
    ok: true,
    projectId: input.projectId,
    total: rows.length,
    counts,
    returned: Math.min(matchingRows.length, input.limit),
    truncated: matchingRows.length > input.limit,
    issues: matchingRows.slice(0, input.limit).map(summarizeTaskBoardRow),
  });
}

function validateStudioIssueInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "arguments must be an object" };
  if (Object.keys(input).some((key) => key !== "issue")) return { error: "only issue is supported" };
  if (typeof input.issue !== "string" || !input.issue.trim() || input.issue.length > 200 || input.issue.includes("\0")) {
    return { error: "issue must be a non-empty identifier of at most 200 characters without NUL bytes" };
  }
  return { issue: input.issue.trim() };
}

function validateStudioFields(input, required, optional = []) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "arguments must be an object" };
  const allowed = new Set([...required, ...optional]);
  if (Object.keys(input).some((key) => !allowed.has(key))) return { error: `only ${[...allowed].join(", ")} are supported` };
  const output = {};
  for (const field of required) {
    if (typeof input[field] !== "string" || !input[field].trim() || input[field].length > 200 || input[field].includes("\0")) {
      return { error: `${field} must be a non-empty identifier of at most 200 characters without NUL bytes` };
    }
    output[field] = input[field].trim();
  }
  for (const field of optional) {
    if (input[field] === undefined) continue;
    if (field === "limit") {
      const maximum = required.includes("run") ? 200 : 100;
      if (!Number.isInteger(input[field]) || input[field] < 1 || input[field] > maximum) {
        return { error: `limit must be an integer from 1 to ${maximum}` };
      }
      output[field] = input[field];
    } else if (field === "after") {
      if (!Number.isSafeInteger(input[field]) || input[field] < 0) return { error: "after must be a non-negative safe integer" };
      output[field] = input[field];
    } else if (field === "types") {
      const supportedTypes = new Set(["text", "thinking", "toolUse", "toolResult", "permission", "input", "checkout", "status", "error", "usage"]);
      if (!Array.isArray(input[field]) || input[field].length > supportedTypes.size ||
          input[field].some((type) => typeof type !== "string" || !supportedTypes.has(type)) ||
          new Set(input[field]).size !== input[field].length) {
        return { error: "types must be a unique array of supported run event types" };
      }
      output[field] = input[field];
    } else if (typeof input[field] !== "string" || !input[field].trim() || input[field].length > 2048 || input[field].includes("\0")) {
      return { error: `${field} must be a non-empty string of at most 2048 characters without NUL bytes` };
    } else {
      output[field] = input[field].trim();
    }
  }
  return { input: output };
}

function buildStudioDiagnosticArgs(name, input) {
  if (name === "studio_queue_wait") return ["board", "wait", input.issue, input.agent, "--json"];
  if (name === "studio_issue_runs") {
    return ["issue", "runs", input.issue, "--limit", String(input.limit ?? 20), ...(input.pageToken ? ["--page-token", input.pageToken] : []), "--json"];
  }
  if (name === "studio_run_events") {
    return [
      "run", "events", input.run,
      ...(input.types || []).flatMap((type) => ["--type", type]),
      ...(input.after === undefined ? [] : ["--after", String(input.after)]),
      "--limit", String(input.limit ?? 50),
      "--json",
    ];
  }
  if (name === "studio_runtime_work") return ["runtime", "work", input.runtime, "--json"];
  if (name === "studio_runtime_runs") return ["runtime", "runs", input.runtime, ...(input.cursor ? ["--cursor", input.cursor] : []), "--json"];
  return null;
}

function studioToolDefinitions() {
  return [
    {
      name: "studio_docs",
      title: "Discover Studio CLI commands",
      description: "Read the command and argument documentation published by the connected NocoBase Studio. Use this before calling an unfamiliar command with run; pass topic as command words, for example [\"issue\", \"update\"].",
      inputSchema: {
        type: "object",
        properties: { topic: { type: "array", items: { type: "string", minLength: 1, maxLength: 128 }, maxItems: 8, description: "Optional nb-studio docs topic, such as [\"issue\", \"update\"]." } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "studio_overview",
      title: "Read Studio operations overview",
      description: "Read identity, projects, five recent issues, agents, runtimes and project-manager routing in one call. Each section preserves its own CLI error so a partial Studio outage does not hide other results. This tool does not change settings or issue state.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "studio_task_board",
      title: "Summarize the Studio task board",
      description: "Read a project's board and return concise status counts, waits, blockers, queue positions, active-run details and next steps for selected issues. Long task descriptions are omitted. Use this for task triage instead of dumping the full board.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: { type: "string", description: "NocoBase Studio project id." },
          statuses: { type: "array", items: { type: "string", enum: ["backlog", "in_progress", "blocked", "in_review", "done", "cancelled"] }, maxItems: 6, description: "Optional issue statuses to include; counts still cover the whole board." },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum issues to return (default 50)." },
        },
        required: ["projectId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "studio_issue_progress",
      title: "Read why a Studio issue is waiting",
      description: "Read Studio's computed progress for one issue, including its active run, queue or runner wait, decision, dependency, checks and next step. Use this before changing issue state or trying to start work.",
      inputSchema: {
        type: "object",
        properties: { issue: { type: "string", description: "Issue identifier, such as PM-46." } },
        required: ["issue"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "studio_queue_wait",
      title: "Diagnose a queued Studio run",
      description: "Read Studio's candidate-runner diagnosis for one queued issue and agent. Uses the documented board wait command and can return QUEUED_RUN_NOT_FOUND when no such queued run exists.",
      inputSchema: {
        type: "object",
        properties: {
          issue: { type: "string", minLength: 1, maxLength: 200, description: "Issue identifier, such as PM-46." },
          agent: { type: "string", minLength: 1, maxLength: 200, description: "Agent identifier that owns the queued run." },
        },
        required: ["issue", "agent"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "studio_issue_runs",
      title: "List recent runs for a Studio issue",
      description: "Read Studio's native run history for an issue, newest first. Supports bounded paging and preserves the CLI response.",
      inputSchema: {
        type: "object",
        properties: {
          issue: { type: "string", minLength: 1, maxLength: 200, description: "Issue identifier, such as PM-46." },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum runs to return (default 20)." },
          pageToken: { type: "string", minLength: 1, maxLength: 2048, description: "Continuation token from the previous page." },
        },
        required: ["issue"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "studio_run_events",
      title: "Read Studio run events",
      description: "Read a bounded page of native run transcript events. Use after with the prior response meta.lastSeq to continue.",
      inputSchema: {
        type: "object",
        properties: {
          run: { type: "string", minLength: 1, maxLength: 200, description: "Studio run identifier." },
          after: { type: "integer", minimum: 0, description: "Return events after this sequence number." },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum events to return (default 50)." },
          types: { type: "array", items: { type: "string", enum: ["text", "thinking", "toolUse", "toolResult", "permission", "input", "checkout", "status", "error", "usage"] }, maxItems: 10, uniqueItems: true, description: "Optional event types to include." },
        },
        required: ["run"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "studio_runtime_work",
      title: "List current work held by a Studio runner",
      description: "Read runs and jobs currently dispatched to or running on one runner, using the native runtime work command.",
      inputSchema: {
        type: "object",
        properties: { runtime: { type: "string", minLength: 1, maxLength: 200, description: "Studio runner identifier." } },
        required: ["runtime"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "studio_runtime_runs",
      title: "List recent runs on a Studio runner",
      description: "Read up to twenty recent runs on one runner; use cursor from meta.nextCursor to continue.",
      inputSchema: {
        type: "object",
        properties: {
          runtime: { type: "string", minLength: 1, maxLength: 200, description: "Studio runner identifier." },
          cursor: { type: "string", minLength: 1, maxLength: 2048, description: "Continuation cursor from the previous page." },
        },
        required: ["runtime"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "studio_start_issue",
      title: "Start a startable Studio issue",
      description: "Call Studio's documented board start command for an idle issue. Studio skips Backlog issues and issues waiting on a person or dependency. Check studio_issue_progress first; do not call this for queued, running, waiting or blocked work.",
      inputSchema: {
        type: "object",
        properties: { issue: { type: "string", description: "Issue identifier, such as PM-12." } },
        required: ["issue"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
  ];
}

async function studioOverview(runCli) {
  const commands = [
    ["identity", ["whoami", "--json"]],
    ["projects", ["project", "list", "--json"]],
    ["recent_issues", ["issue", "search", "--limit", "5", "--json"]],
    ["agents", ["agent", "list", "--json"]],
    ["runtimes", ["runtime", "list", "--json"]],
    ["project_manager", ["project-manager", "get", "--json"]],
  ];
  const checks = [];
  for (const [name, args] of commands) {
    const result = await runCli(args, OVERVIEW_COMMAND_TIMEOUT_MS);
    let processResult;
    try {
      processResult = JSON.parse(result.content?.find((item) => item.type === "text")?.text || "{}");
    } catch {
      processResult = { stdout: "", stderr: "MCP returned an invalid process result", exitCode: 1, signal: null };
    }
    let response;
    try {
      response = JSON.parse(processResult.stdout || "");
    } catch {
      response = undefined;
    }
      const commandOk = processResult.exitCode === 0 && response !== null && typeof response === "object" && response?.ok === true;
    checks.push({
      name,
      args,
      ok: commandOk,
      exitCode: processResult.exitCode,
      signal: processResult.signal || null,
      ...(processResult.timedOut ? { timedOut: true } : {}),
      ...(processResult.stderr ? { stderr: processResult.stderr } : {}),
      ...(response === undefined ? { stdout: processResult.stdout || "" } : { response }),
    });
  }
  return textResult({ ok: checks.every((check) => check.ok), checks });
}

function createServer({ execFileImpl = execFile, platform = process.platform, env = process.env, cwd = process.cwd(), retryDelayMs = WSL_STARTUP_RETRY_DELAY_MS } = {}) {
  const server = new Server({ name: "nocobase-studio-mcp", version: "1.4.0" }, { capabilities: { tools: {} } });
  const executable = resolveExecutable(platform, env);
  let wslQueue = Promise.resolve();
  const runCli = (args, timeout) => {
    const attempt = (attemptsLeft) => new Promise((resolve) => {
      try {
        execFileImpl(
          executable.file,
          [...executable.prefixArgs, ...args],
          { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: "buffer" },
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
              if (!result.stderr) result.stderr = `Command timed out after ${timeout} ms${error.signal ? ` (${error.signal})` : ""}`;
            }
            if (error && !result.stderr) result.stderr = error.message;
            if (platform === "win32" && attemptsLeft > 1 && isWslStartupFailure(result)) {
              setTimeout(() => resolve(attempt(attemptsLeft - 1)), retryDelayMs);
              return;
            }
            resolve(textResult(result));
          },
        );
      } catch (error) {
        resolve(textResult({ stdout: "", stderr: error instanceof Error ? error.message : String(error), exitCode: 1, signal: null }));
      }
    });
    const invoke = () => attempt(WSL_STARTUP_MAX_ATTEMPTS);
    if (platform !== "win32") return invoke();
    const result = wslQueue.then(invoke, invoke);
    wslQueue = result.then(() => undefined, () => undefined);
    return result;
  };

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
      ...studioToolDefinitions(),
      ...issueToolDefinitions(),
      ...memoryToolDefinitions(),
      ...knowledgeToolDefinitions(),
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name === "studio_docs") {
      const parsed = validateStudioDocsInput(request.params.arguments);
      if (parsed.error) return toolError("INVALID_ARGUMENT", parsed.error);
      return runCli(["docs", ...parsed.topic, "--json"], DEFAULT_TIMEOUT_MS);
    }
    if (request.params.name === "studio_overview") {
      const input = request.params.arguments || {};
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) {
        return toolError("INVALID_ARGUMENT", "studio_overview does not accept arguments");
      }
      return studioOverview(runCli);
    }
    if (request.params.name === "studio_task_board") {
      const parsed = validateStudioTaskBoardInput(request.params.arguments);
      if (parsed.error) return toolError("INVALID_ARGUMENT", parsed.error);
      return studioTaskBoard(runCli, parsed.input);
    }
    if (request.params.name === "studio_issue_progress" || request.params.name === "studio_start_issue") {
      const parsed = validateStudioIssueInput(request.params.arguments);
      if (parsed.error) return toolError("INVALID_ARGUMENT", parsed.error);
      const args = request.params.name === "studio_issue_progress"
        ? ["issue", "progress", parsed.issue, "--json"]
        : ["board", "start", parsed.issue, "--json"];
      return runCli(args, DEFAULT_TIMEOUT_MS);
    }
    if (["studio_queue_wait", "studio_issue_runs", "studio_run_events", "studio_runtime_work", "studio_runtime_runs"].includes(request.params.name)) {
      const schemas = {
        studio_queue_wait: { required: ["issue", "agent"], optional: [] },
        studio_issue_runs: { required: ["issue"], optional: ["limit", "pageToken"] },
        studio_run_events: { required: ["run"], optional: ["after", "limit", "types"] },
        studio_runtime_work: { required: ["runtime"], optional: [] },
        studio_runtime_runs: { required: ["runtime"], optional: ["cursor"] },
      };
      const schema = schemas[request.params.name];
      const parsed = validateStudioFields(request.params.arguments, schema.required, schema.optional);
      if (parsed.error) return toolError("INVALID_ARGUMENT", parsed.error);
      return runCli(buildStudioDiagnosticArgs(request.params.name, parsed.input), DEFAULT_TIMEOUT_MS);
    }
    if (request.params.name.startsWith("project_memory_")) {
      return callProjectMemoryTool(request.params.name, request.params.arguments, env, cwd);
    }
    if (request.params.name.startsWith("issue_")) {
      const parsed = validateIssueInput(request.params.name, request.params.arguments);
      if (parsed.error) return toolError("INVALID_ARGUMENT", parsed.error);
      return runCli(buildIssueArgs(request.params.name, parsed.input), DEFAULT_TIMEOUT_MS);
    }
    if (request.params.name.startsWith("knowledge_")) {
      const parsed = validateKnowledgeInput(request.params.name, request.params.arguments);
      if (parsed.error) return toolError("INVALID_ARGUMENT", parsed.error);
      return runCli(buildKnowledgeArgs(request.params.name, parsed.input), DEFAULT_TIMEOUT_MS);
    }
    if (request.params.name !== "run") throw new Error("Unknown tool");
    const parsed = validateCallArgs(request.params.arguments);
    if (parsed.error) return textResult({ stdout: "", stderr: parsed.error, exitCode: 2, signal: null });
    return runCli(parsed.args, parsed.timeout);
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

module.exports = { createServer, decodeProcessOutput, isTimedOut, isWslStartupFailure, normalizeExitCode, resolveExecutable, validateCallArgs };
