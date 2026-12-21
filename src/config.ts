export type McpTransport = "http" | "stdio";

export interface HarnessConfig {
  nocobaseUrl: string;
  basePath: string;
  apiKey?: string;
  username?: string;
  password?: string;
  port: number;
  transport: McpTransport;
  mcpPath: string;
  token?: string;
  timeoutMs: number;
  commit?: string;
}

function cleanPath(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HarnessConfig {
  const port = Number(env.HARNESS_PORT ?? env.PORT ?? 3000);
  const timeout = Number(env.HARNESS_TIMEOUT_MS ?? 10000);
  const requestedTransport = (env.MCP_TRANSPORT ?? "http").toLowerCase();

  return {
    nocobaseUrl: (env.NOCOBASE_URL ?? "http://nocobase-v3-beta.localhost").replace(/\/+$/, ""),
    basePath: cleanPath(env.NOCOBASE_BASE_PATH ?? "/main"),
    apiKey: env.NOCOBASE_API_KEY || undefined,
    username: env.NOCOBASE_USERNAME || undefined,
    password: env.NOCOBASE_PASSWORD || undefined,
    port: Number.isFinite(port) && port > 0 ? port : 3000,
    transport: requestedTransport === "stdio" ? "stdio" : "http",
    mcpPath: cleanPath(env.MCP_PATH ?? "/mcp") || "/mcp",
    token: env.HARNESS_TOKEN || undefined,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 10000,
    commit: env.SOURCE_COMMIT || env.HARNESS_COMMIT || undefined,
  };
}

export function apiBaseUrl(config: HarnessConfig): string {
  return `${config.nocobaseUrl}${config.basePath}/api`;
}
