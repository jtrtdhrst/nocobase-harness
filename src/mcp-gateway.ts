import { createHash, timingSafeEqual } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

export interface GatewayUpstreamConfig {
  name: string;
  url: string;
  headers: Record<string, string>;
}

export interface GatewayProfileConfig {
  token: string;
  allow: string[];
}

export interface McpGatewayConfig {
  path: string;
  upstreams: GatewayUpstreamConfig[];
  profiles: Record<string, GatewayProfileConfig>;
}

interface UpstreamState {
  config: GatewayUpstreamConfig;
  client?: Client;
  tools: Tool[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(value: string | undefined, variable: string): unknown {
  if (!value) throw new Error(variable + " is required when the MCP gateway is configured.");
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(variable + " must contain valid JSON.");
  }
}

function resolveEnvironmentReferences(value: string, env: NodeJS.ProcessEnv, variable: string): string {
  return value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const resolved = env[name];
    if (!resolved) throw new Error(variable + " references missing environment variable " + name + ".");
    return resolved;
  });
}

function matchesTool(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    const expression = "^" + pattern.split("*").map(escapeRegex).join(".*") + "$";
    return new RegExp(expression).test(name);
  });
}

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function parseObject(value: unknown, variable: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(variable + " must be a JSON object.");
  return value;
}

function parseGatewayPath(value: string | undefined): string {
  const path = (value ?? "/gateway/mcp").trim().replace(/\/+$/, "");
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("?") || path.includes("#")) {
    throw new Error("MCP_GATEWAY_PATH must be an absolute URL path without a query or fragment.");
  }
  if (path === "/mcp" || path === "/healthz") {
    throw new Error("MCP_GATEWAY_PATH must not overlap /mcp or /healthz.");
  }
  return path || "/gateway/mcp";
}

export function loadMcpGatewayConfig(env: NodeJS.ProcessEnv = process.env): McpGatewayConfig | undefined {
  const upstreamsValue = env.MCP_GATEWAY_UPSTREAMS_JSON;
  const profilesValue = env.MCP_GATEWAY_PROFILES_JSON;
  const tokenEnvsValue = env.MCP_GATEWAY_PROFILE_TOKEN_ENVS_JSON;

  if (!upstreamsValue && !profilesValue && !tokenEnvsValue) return undefined;
  if (!upstreamsValue || !profilesValue || !tokenEnvsValue) {
    throw new Error(
      "MCP_GATEWAY_UPSTREAMS_JSON, MCP_GATEWAY_PROFILES_JSON and MCP_GATEWAY_PROFILE_TOKEN_ENVS_JSON must be configured together.",
    );
  }

  const rawUpstreams = parseJson(upstreamsValue, "MCP_GATEWAY_UPSTREAMS_JSON");
  if (!Array.isArray(rawUpstreams) || rawUpstreams.length < 1 || rawUpstreams.length > 32) {
    throw new Error("MCP_GATEWAY_UPSTREAMS_JSON must be an array with 1 to 32 entries.");
  }

  const upstreamNames = new Set<string>();
  const upstreams = rawUpstreams.map((raw, index): GatewayUpstreamConfig => {
    if (!isRecord(raw)) throw new Error("MCP gateway upstream " + index + " must be an object.");
    const name = raw.name;
    const urlValue = raw.url;
    const rawHeaders = raw.headers ?? {};
    if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,40}$/.test(name)) {
      throw new Error("MCP gateway upstream " + index + " has an invalid name.");
    }
    if (upstreamNames.has(name)) throw new Error("Duplicate MCP gateway upstream name: " + name + ".");
    upstreamNames.add(name);
    if (typeof urlValue !== "string") throw new Error("MCP gateway upstream " + name + " requires a URL.");
    const url = new URL(urlValue);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
      throw new Error("MCP gateway upstream " + name + " must use an HTTP(S) URL without embedded credentials.");
    }
    if (!isRecord(rawHeaders)) throw new Error("Headers for MCP gateway upstream " + name + " must be an object.");
    const headers: Record<string, string> = {};
    for (const [headerName, headerValue] of Object.entries(rawHeaders)) {
      if (typeof headerValue !== "string") {
        throw new Error("Header " + headerName + " for MCP gateway upstream " + name + " must be a string.");
      }
      headers[headerName] = resolveEnvironmentReferences(
        headerValue,
        env,
        "MCP_GATEWAY_UPSTREAMS_JSON",
      );
    }
    try {
      new Headers(headers);
    } catch {
      throw new Error("MCP gateway upstream " + name + " has an invalid HTTP header.");
    }
    return { name, url: url.toString(), headers };
  });

  const rawProfiles = parseObject(parseJson(profilesValue, "MCP_GATEWAY_PROFILES_JSON"), "MCP_GATEWAY_PROFILES_JSON");
  const rawTokenEnvs = parseObject(
    parseJson(tokenEnvsValue, "MCP_GATEWAY_PROFILE_TOKEN_ENVS_JSON"),
    "MCP_GATEWAY_PROFILE_TOKEN_ENVS_JSON",
  );
  const profileNames = Object.keys(rawProfiles);
  if (profileNames.length < 1 || profileNames.length > 32) {
    throw new Error("MCP_GATEWAY_PROFILES_JSON must define 1 to 32 profiles.");
  }
  const tokenNames = Object.keys(rawTokenEnvs);
  if (tokenNames.length !== profileNames.length || tokenNames.some((name) => !(name in rawProfiles))) {
    throw new Error("MCP gateway profiles and token environment mappings must have identical profile names.");
  }

  const profiles: Record<string, GatewayProfileConfig> = {};
  const tokenHashes = new Set<string>();
  for (const name of profileNames) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,40}$/.test(name)) {
      throw new Error("Invalid MCP gateway profile name: " + name + ".");
    }
    const rawAllow = rawProfiles[name];
    const tokenEnv = rawTokenEnvs[name];
    if (
      !Array.isArray(rawAllow) ||
      rawAllow.length < 1 ||
      rawAllow.some((pattern) => typeof pattern !== "string" || !pattern || pattern === "*")
    ) {
      throw new Error("MCP gateway profile " + name + " requires namespaced allow patterns.");
    }
    const allow = rawAllow as string[];
    if (allow.some((pattern) => !Array.from(upstreamNames).some((upstreamName) => pattern.startsWith(upstreamName + "__")))) {
      throw new Error("MCP gateway profile " + name + " allow patterns must start with a configured upstream name.");
    }
    if (typeof tokenEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(tokenEnv)) {
      throw new Error("MCP gateway profile " + name + " requires a valid token environment variable name.");
    }
    const token = env[tokenEnv];
    if (!token) throw new Error("MCP gateway profile " + name + " is missing " + tokenEnv + ".");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    if (tokenHashes.has(tokenHash)) throw new Error("MCP gateway profile tokens must be unique.");
    tokenHashes.add(tokenHash);
    profiles[name] = { token, allow };
  }

  return {
    path: parseGatewayPath(env.MCP_GATEWAY_PATH),
    upstreams,
    profiles,
  };
}

export class McpGateway {
  readonly path: string;
  private readonly profiles: Record<string, GatewayProfileConfig>;
  private readonly upstreams: UpstreamState[];

  constructor(config: McpGatewayConfig) {
    this.path = config.path;
    this.profiles = config.profiles;
    this.upstreams = config.upstreams.map((upstream) => ({ config: upstream, tools: [] }));
  }

  async connect(): Promise<void> {
    await Promise.all(
      this.upstreams.map(async (upstream) => {
        const client = new Client({ name: "nocobase-mcp-gateway", version: "0.1.0" });
        const transport = new StreamableHTTPClientTransport(new URL(upstream.config.url), {
          requestInit: { headers: upstream.config.headers },
        });
        try {
          await client.connect(transport);
          const tools: Tool[] = [];
          let cursor: string | undefined;
          const seenCursors = new Set<string>();
          for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
            const page = await client.listTools(cursor ? { cursor } : {});
            tools.push(...page.tools);
            if (!page.nextCursor) break;
            if (seenCursors.has(page.nextCursor)) {
              throw new Error("MCP upstream returned a repeated pagination cursor.");
            }
            seenCursors.add(page.nextCursor);
            cursor = page.nextCursor;
            if (pageNumber === 99) throw new Error("MCP upstream tool list exceeded 100 pages.");
          }
          upstream.client = client;
          upstream.tools = tools;
        } catch {
          await client.close().catch(() => undefined);
          upstream.client = undefined;
          upstream.tools = [];
        }
      }),
    );
  }

  authenticate(authorization: string | undefined): string | undefined {
    const match = authorization?.match(/^Bearer\s+([^\s]+)$/i);
    if (!match) return undefined;
    const received = createHash("sha256").update(match[1]).digest();
    let matched: string | undefined;
    for (const [name, profile] of Object.entries(this.profiles)) {
      const expected = createHash("sha256").update(profile.token).digest();
      if (timingSafeEqual(received, expected)) matched = name;
    }
    return matched;
  }

  status(): { enabled: true; upstreams: Array<{ name: string; connected: boolean; toolCount: number }> } {
    return {
      enabled: true,
      upstreams: this.upstreams.map((upstream) => ({
        name: upstream.config.name,
        connected: Boolean(upstream.client),
        toolCount: upstream.tools.length,
      })),
    };
  }

  createServer(profileName: string): Server {
    const profile = this.profiles[profileName];
    if (!profile) throw new Error("Unknown MCP gateway profile.");

    const routes = new Map<string, { upstream: UpstreamState; tool: Tool }>();
    for (const upstream of this.upstreams) {
      for (const tool of upstream.tools) {
        const name = upstream.config.name + "__" + tool.name;
        if (!matchesTool(name, profile.allow)) continue;
        if (routes.has(name)) throw new Error("Duplicate namespaced MCP tool: " + name + ".");
        routes.set(name, { upstream, tool });
      }
    }

    const server = new Server(
      { name: "nocobase-mcp-gateway", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: Array.from(routes.entries()).map(([name, route]) => ({ ...route.tool, name })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const route = routes.get(request.params.name);
      if (!route) throw new Error("Tool is not available in this MCP gateway profile.");
      if (!route.upstream.client) throw new Error("MCP upstream is unavailable.");
      return route.upstream.client.callTool({
        name: route.tool.name,
        arguments: request.params.arguments ?? {},
      });
    });
    return server;
  }

  async close(): Promise<void> {
    await Promise.all(
      this.upstreams.map(async (upstream) => {
        if (upstream.client) await upstream.client.close().catch(() => undefined);
        upstream.client = undefined;
        upstream.tools = [];
      }),
    );
  }
}
