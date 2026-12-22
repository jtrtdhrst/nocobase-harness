#!/usr/bin/env node
/**
 * Unified MCP gateway: aggregates multiple MCP servers (stdio or Streamable HTTP)
 * behind Streamable HTTP endpoints with namespaced tools (`upstream__tool`).
 *
 * Public endpoints select their own tool catalog by Host header:
 *   coolify-mcp.kompaszbiorek.pl/mcp  -> coolify upstream (46 tools)
 *   mcp-nocobase.kompaszbiorek.pl/mcp -> nocobase + harness upstreams (26 tools)
 * Local aliases: /coolify/mcp, /nocobase/mcp; localhost /mcp exposes all upstreams.
 *
 * Optional configuration (built-in Coolify + NocoBase + harness upstreams by default):
 *   UNIFIED_MCP_UPSTREAMS_JSON  JSON array of upstream definitions
 *   or UNIFIED_MCP_CONFIG       path to a JSON file containing that array
 *
 * Upstream definitions:
 *   { "name": "coolify", "transport": "stdio", "command": "node", "args": ["..."], "env": { "KEY": "{env:KEY}" } }
 *   { "name": "harness", "transport": "http", "url": "https://.../mcp", "headers": { "Authorization": "Bearer {env:TOKEN}" } }
 *
 * HTTP configuration:
 *   UNIFIED_MCP_PORT (or PORT)       default 3108
 *   UNIFIED_MCP_HOST (or HOST)       default 127.0.0.1
 *   UNIFIED_MCP_PATH                 default /mcp
 *   UNIFIED_MCP_TOKEN                optional bearer token for /mcp
 *   UNIFIED_MCP_TOOL_TIMEOUT_MS      default 300000
 *   SOURCE_COMMIT / UNIFIED_MCP_COMMIT  reported by /healthz
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const VERSION = "1.0.0";
const SERVICE_NAME = "unified-mcp";
const CONNECT_TIMEOUT_MS = Number(process.env.UNIFIED_MCP_CONNECT_TIMEOUT_MS || 30000);
const TOOL_TIMEOUT_MS = Number(process.env.UNIFIED_MCP_TOOL_TIMEOUT_MS || 300000);
const PORT = Number(process.env.UNIFIED_MCP_PORT || process.env.PORT || 3108);
const HOST = process.env.UNIFIED_MCP_HOST || process.env.HOST || "127.0.0.1";
const MCP_PATH = process.env.UNIFIED_MCP_PATH || "/mcp";
const AUTH_TOKEN = process.env.UNIFIED_MCP_TOKEN || "";
const COMMIT = process.env.SOURCE_COMMIT || process.env.UNIFIED_MCP_COMMIT || null;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const ENV_PATTERN = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ENV_INLINE_PATTERN = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;

function resolveEnv(value) {
  if (typeof value === "string") {
    const exact = value.match(ENV_PATTERN);
    if (exact) return process.env[exact[1]] ?? "";
    return value.replace(ENV_INLINE_PATTERN, (_match, name) => process.env[name] ?? "");
  }
  if (Array.isArray(value)) return value.map(resolveEnv);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveEnv(item)]),
    );
  }
  return value;
}

function defaultUpstreamDefinitions() {
  return [
    {
      name: "coolify",
      transport: "stdio",
      command: "node",
      args: [resolve(MODULE_DIR, "node_modules", "@masonator", "coolify-mcp", "dist", "index.js")],
      env: {
        COOLIFY_BASE_URL: process.env.COOLIFY_BASE_URL || "http://127.0.0.1:8000",
        COOLIFY_ACCESS_TOKEN: "{env:COOLIFY_ACCESS_TOKEN}",
      },
    },
    {
      name: "nocobase",
      transport: "stdio",
      command: "node",
      args: [resolve(MODULE_DIR, "studio", "server.js")],
    },
    {
      name: "harness",
      transport: "stdio",
      command: "node",
      args: [resolve(MODULE_DIR, "harness", "server.mjs")],
      env: {
        NOCOBASE_URL: process.env.NOCOBASE_URL || "https://nocobase-git-hooks.kompaszbiorek.pl",
        NOCOBASE_BASE_PATH: process.env.NOCOBASE_BASE_PATH || "/main",
        NOCOBASE_API_KEY: process.env.NOCOBASE_API_KEY || process.env.NB_STUDIO_API_KEY || "",
        NOCOBASE_USERNAME: process.env.NOCOBASE_USERNAME || "",
        NOCOBASE_PASSWORD: process.env.NOCOBASE_PASSWORD || "",
        NOCOBASE_TIMEOUT_MS: process.env.NOCOBASE_TIMEOUT_MS || "",
      },
    },
  ];
}

function loadUpstreamDefinitions() {
  let raw = process.env.UNIFIED_MCP_UPSTREAMS_JSON;
  if (!raw && process.env.UNIFIED_MCP_CONFIG) {
    raw = readFileSync(process.env.UNIFIED_MCP_CONFIG, "utf8");
  }
  const parsed = raw ? JSON.parse(raw) : { upstreams: defaultUpstreamDefinitions() };
  const list = Array.isArray(parsed) ? parsed : parsed.upstreams;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("Upstream configuration must be a non-empty array");
  }
  const names = new Set();
  return list.map((definition) => {
    const resolved = resolveEnv(definition);
    const name = String(resolved.name || "").trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new Error(`Invalid upstream name: ${JSON.stringify(resolved.name)}`);
    }
    if (names.has(name)) {
      throw new Error(`Duplicate upstream name: ${name}`);
    }
    names.add(name);
    const transport = resolved.transport || (resolved.url ? "http" : "stdio");
    if (transport !== "stdio" && transport !== "http") {
      throw new Error(`Upstream ${name}: unsupported transport ${transport}`);
    }
    if (transport === "stdio" && !resolved.command) {
      throw new Error(`Upstream ${name}: stdio transport requires command`);
    }
    if (transport === "http" && !resolved.url) {
      throw new Error(`Upstream ${name}: http transport requires url`);
    }
    return { ...resolved, name, transport };
  });
}

function processEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  for (const [key, value] of Object.entries(extra || {})) {
    if (value !== undefined && value !== null) env[key] = String(value);
  }
  return env;
}

function hostProfile(hostHeader) {
  const host = String(hostHeader || "").split(":")[0].toLowerCase();
  if (host === "coolify-mcp.kompaszbiorek.pl" || host.startsWith("coolify-mcp.")) return "coolify";
  if (host === "mcp-nocobase.kompaszbiorek.pl" || host.startsWith("mcp-nocobase.")) return "nocobase";
  return "all";
}

function requestProfile(request, pathname, mcpPath) {
  if (pathname === "/coolify/mcp") return "coolify";
  if (pathname === "/nocobase/mcp") return "nocobase";
  if (pathname === mcpPath) return hostProfile(request.headers.host);
  return null;
}

function buildProfiles(manager) {
  const available = new Set(manager.upstreams.map((upstream) => upstream.name));
  const profiles = {
    all: { upstreams: new Set(available) },
  };
  if (available.has("coolify")) {
    profiles.coolify = { upstreams: new Set(["coolify"]) };
  }
  const nocobaseUpstreams = ["nocobase", "harness"].filter((name) => available.has(name));
  if (nocobaseUpstreams.length > 0) {
    profiles.nocobase = { upstreams: new Set(nocobaseUpstreams) };
  }
  return profiles;
}

function selectProfile(profiles, name) {
  return profiles[name] || profiles.all;
}

function createTransport(definition) {
  if (definition.transport === "stdio") {
    const command = definition.command === "node" ? process.execPath : definition.command;
    return new StdioClientTransport({
      command,
      args: Array.isArray(definition.args) ? definition.args.map(String) : [],
      env: processEnv(definition.env),
      cwd: definition.cwd || undefined,
      stderr: "inherit",
    });
  }
  const headers = {};
  for (const [key, value] of Object.entries(definition.headers || {})) {
    headers[key] = String(value);
  }
  return new StreamableHTTPClientTransport(new URL(definition.url), {
    requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
  });
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class Upstream {
  constructor(definition) {
    this.definition = definition;
    this.name = definition.name;
    this.transport = definition.transport;
    this.client = null;
    this.connecting = null;
    this.tools = [];
    this.error = null;
  }

  status() {
    return {
      name: this.name,
      transport: this.transport,
      connected: Boolean(this.client),
      toolCount: this.tools.length,
      error: this.error,
    };
  }

  async connect() {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = this._connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async _connect() {
    this.error = null;
    const transport = createTransport(this.definition);
    const client = new Client(
      { name: `unified-mcp-${this.name}`, version: VERSION },
      { capabilities: {} },
    );
    client.onerror = (error) => {
      console.error(`[${SERVICE_NAME}] upstream ${this.name} error: ${error.message}`);
    };
    client.onclose = () => {
      if (this.client === client) {
        this.client = null;
        this.tools = [];
        console.error(`[${SERVICE_NAME}] upstream ${this.name} disconnected`);
      }
    };
    try {
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `connect ${this.name}`);
      this.client = client;
      await this.refreshTools();
      console.error(
        `[${SERVICE_NAME}] upstream ${this.name} connected (${this.tools.length} tools)`,
      );
      return client;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.client = null;
      this.tools = [];
      try {
        await transport.close();
      } catch {
        // Ignore cleanup errors for a failed connection.
      }
      throw error;
    }
  }

  async refreshTools() {
    if (!this.client) return [];
    const tools = [];
    let cursor;
    do {
      const result = await withTimeout(
        this.client.listTools(cursor ? { cursor } : undefined),
        CONNECT_TIMEOUT_MS,
        `listTools ${this.name}`,
      );
      tools.push(...(result.tools || []));
      cursor = result.nextCursor;
    } while (cursor);
    this.tools = tools;
    this.error = null;
    return tools;
  }

  async ensureConnected() {
    if (!this.client) await this.connect();
    return this.client;
  }

  async listTools() {
    try {
      await this.ensureConnected();
      if (this.tools.length === 0) await this.refreshTools();
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      return [];
    }
    return this.tools;
  }

  async callTool(toolName, args) {
    try {
      await this.ensureConnected();
      return await this.client.callTool(
        { name: toolName, arguments: args ?? {} },
        undefined,
        { timeout: TOOL_TIMEOUT_MS },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Retry once on a dropped transport; do not retry tool-level errors returned by the server.
      if (!this.client) {
        await this.connect();
        return await this.client.callTool(
          { name: toolName, arguments: args ?? {} },
          undefined,
          { timeout: TOOL_TIMEOUT_MS },
        );
      }
      if (/closed|not connected|connection/i.test(message) && !/tool/i.test(message)) {
        this.client = null;
        this.tools = [];
        await this.connect();
        return await this.client.callTool(
          { name: toolName, arguments: args ?? {} },
          undefined,
          { timeout: TOOL_TIMEOUT_MS },
        );
      }
      throw error;
    }
  }

  async close() {
    const client = this.client;
    this.client = null;
    this.tools = [];
    if (client) {
      try {
        await client.close();
      } catch {
        // Ignore shutdown errors.
      }
    }
  }
}

class UpstreamManager {
  constructor(definitions) {
    this.upstreams = definitions.map((definition) => new Upstream(definition));
    this.index = new Map();
  }

  async init() {
    await Promise.allSettled(
      this.upstreams.map(async (upstream) => {
        try {
          await upstream.connect();
        } catch (error) {
          upstream.error = error instanceof Error ? error.message : String(error);
          console.error(`[${SERVICE_NAME}] upstream ${upstream.name} failed: ${upstream.error}`);
        }
      }),
    );
    await this.refreshIndex();
  }

  async refreshIndex() {
    const index = new Map();
    for (const upstream of this.upstreams) {
      const tools = await upstream.listTools();
      for (const tool of tools) {
        if (!tool || typeof tool.name !== "string" || tool.name.length === 0) continue;
        const prefixed = `${upstream.name}__${tool.name}`;
        index.set(prefixed, { upstream, toolName: tool.name, tool });
      }
    }
    this.index = index;
    return index;
  }

  async listTools(allowed = null) {
    const index = await this.refreshIndex();
    const tools = [];
    for (const upstream of this.upstreams) {
      if (allowed && !allowed.has(upstream.name)) continue;
      for (const [prefixed, entry] of index) {
        if (entry.upstream !== upstream) continue;
        tools.push({
          ...entry.tool,
          name: prefixed,
          description: entry.tool.description
            ? `[${upstream.name}] ${entry.tool.description}`
            : `[${upstream.name}] ${entry.toolName}`,
        });
      }
    }
    return tools;
  }

  async callTool(prefixedName, args, allowed = null) {
    const isAllowed = (entry) => !allowed || allowed.has(entry.upstream.name);
    let entry = this.index.get(prefixedName);
    if (!entry || !isAllowed(entry)) {
      await this.refreshIndex();
      entry = this.index.get(prefixedName);
    }
    // Connector wrappers use dotted names; keep the public tools/list catalog namespaced.
    // `colify.*` is the connector alias for the Coolify upstream.
    const dottedName = /^(nocobase|studio|colify)\.(.+)$/.exec(prefixedName);
    if ((!entry || !isAllowed(entry)) && dottedName) {
      const dottedUpstream = dottedName[1] === "colify" ? "coolify" : dottedName[1];
      const dottedEntry = this.index.get(`${dottedUpstream}__${dottedName[2]}`);
      if (dottedEntry && isAllowed(dottedEntry)) entry = dottedEntry;
    }
    if ((!entry || !isAllowed(entry)) && !dottedName && !prefixedName.includes("__")) {
      const compatibilityMatches = ["nocobase", "studio"]
        .map((prefix) => this.index.get(`${prefix}__${prefixedName}`))
        .filter(Boolean)
        .filter(isAllowed);
      if (compatibilityMatches.length === 1) entry = compatibilityMatches[0];
    }
    if (!entry || !isAllowed(entry)) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Unknown tool: ${prefixedName}. Use tools/list to see available namespaced tools.`,
          },
        ],
      };
    }
    return entry.upstream.callTool(entry.toolName, args);
  }

  statuses(allowed = null) {
    return this.upstreams
      .filter((upstream) => !allowed || allowed.has(upstream.name))
      .map((upstream) => upstream.status());
  }

  toolCount(allowed = null) {
    if (!allowed) return this.index.size;
    let count = 0;
    for (const entry of this.index.values()) {
      if (allowed.has(entry.upstream.name)) count += 1;
    }
    return count;
  }

  async close() {
    await Promise.allSettled(this.upstreams.map((upstream) => upstream.close()));
  }
}

function createMcpServer(manager, allowed = null) {
  const server = new Server(
    { name: SERVICE_NAME, version: VERSION },
    { capabilities: { tools: { listChanged: false } } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await manager.listTools(allowed);
    return { tools };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const params = request.params || {};
    if (typeof params.name !== "string" || params.name.length === 0) {
      return {
        isError: true,
        content: [{ type: "text", text: "Missing tool name" }],
      };
    }
    try {
      return await manager.callTool(params.name, params.arguments ?? {}, allowed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[${SERVICE_NAME}] tool ${params.name} failed: ${message}`);
      return {
        isError: true,
        content: [{ type: "text", text: message }],
      };
    }
  });
  return server;
}

function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

async function main() {
  const definitions = loadUpstreamDefinitions();
  const manager = new UpstreamManager(definitions);
  await manager.init();
  const profiles = buildProfiles(manager);

  const sessions = new Map();
  const httpServer = createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (pathname === "/healthz") {
      const profileName = hostProfile(request.headers.host);
      const profile = selectProfile(profiles, profileName);
      const payload = {
        ok: true,
        service: SERVICE_NAME,
        transport: "http",
        commit: COMMIT,
        profile: profileName in profiles ? profileName : "all",
        tools: manager.toolCount(profile.upstreams),
        upstreams: manager.statuses(profile.upstreams),
      };
      if (!(profileName in profiles)) {
        payload.profiles = Object.fromEntries(
          Object.entries(profiles).map(([name, item]) => [
            name,
            {
              tools: manager.toolCount(item.upstreams),
              upstreams: manager.statuses(item.upstreams).map((upstream) => upstream.name),
            },
          ]),
        );
      }
      sendJson(response, 200, payload);
      return;
    }
    const profileName = requestProfile(request, pathname, MCP_PATH);
    if (!profileName) {
      sendJson(response, 404, { error: "Not found" });
      return;
    }
    if (AUTH_TOKEN && request.headers.authorization !== `Bearer ${AUTH_TOKEN}`) {
      sendJson(response, 401, { error: "Missing or invalid bearer token" });
      return;
    }
    try {
      const body = await readBody(request);
      const header = request.headers["mcp-session-id"];
      const sessionId = Array.isArray(header) ? header[0] : header;
      if (sessionId) {
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(response, 404, { error: "Unknown MCP session" });
          return;
        }
        await session.transport.handleRequest(request, response, body);
        return;
      }
      if (request.method === "DELETE") {
        sendJson(response, 404, { error: "Unknown MCP session" });
        return;
      }
      const profile = selectProfile(profiles, profileName);
      let server;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { server, transport });
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
        },
      });
      server = createMcpServer(manager, profile.upstreams);
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch (error) {
      if (!response.headersSent) {
        const status = error instanceof SyntaxError ? 400 : 500;
        const message =
          status === 400
            ? "Invalid JSON request body"
            : error instanceof Error
              ? error.message
              : String(error);
        sendJson(response, status, { error: message });
      } else if (!response.writableEnded) {
        response.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(PORT, HOST, resolve);
  });
  const profileSummary = Object.entries(profiles)
    .map(([name, profile]) => `${name}=${manager.toolCount(profile.upstreams)}`)
    .join(", ");
  console.error(
    `[${SERVICE_NAME}] listening on http://${HOST}:${PORT}${MCP_PATH} (${manager.toolCount()} tools total; ${profileSummary})`,
  );

  let closing = false;
  async function shutdown(signal) {
    if (closing) return;
    closing = true;
    console.error(`[${SERVICE_NAME}] received ${signal}, shutting down`);
    for (const session of sessions.values()) {
      try {
        await session.transport.close();
      } catch {
        // Ignore close errors.
      }
    }
    sessions.clear();
    await new Promise((resolve) => httpServer.close(() => resolve()));
    await manager.close();
    process.exit(0);
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(`[${SERVICE_NAME}] fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
