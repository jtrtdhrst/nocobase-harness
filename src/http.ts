import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { HarnessConfig } from "./config.js";
import type { McpGateway } from "./mcp-gateway.js";
import { createMcpServer } from "./server.js";

interface Session {
  transport: StreamableHTTPServerTransport;
  profile?: string;
  path: string;
}

async function readBody(request: IncomingMessage): Promise<unknown | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

export function createHttpServer(config: HarnessConfig, gateway?: McpGateway): Server {
  const sessions = new Map<string, Session>();

  return createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;

    if (path === "/healthz") {
      const health = { ok: true, service: "nocobase-harness", transport: "http" };
      sendJson(response, 200, gateway ? { ...health, gateway: gateway.status() } : health);
      return;
    }
    const isGateway = Boolean(gateway && path === gateway.path);
    if (path !== config.mcpPath && !isGateway) {
      sendJson(response, 404, { error: "Not found" });
      return;
    }
    const profile = isGateway ? gateway?.authenticate(request.headers.authorization) : undefined;
    if (isGateway && !profile) {
      sendJson(response, 401, { error: "Missing or invalid bearer token" });
      return;
    }
    if (!isGateway && config.token && request.headers.authorization !== `Bearer ${config.token}`) {
      sendJson(response, 401, { error: "Missing or invalid bearer token" });
      return;
    }

    try {
      const header = request.headers["mcp-session-id"];
      const sessionId = Array.isArray(header) ? header[0] : header;
      const session = sessionId ? sessions.get(sessionId) : undefined;
      if (session) {
        if (session.profile !== profile || session.path !== path) {
          sendJson(response, 403, { error: "MCP session is bound to another gateway profile" });
          return;
        }
        await session.transport.handleRequest(request, response, await readBody(request));
        return;
      }
      if (request.method === "DELETE") {
        sendJson(response, 404, { error: "Unknown MCP session" });
        return;
      }

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, profile, path });
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
        },
      });
      const server = isGateway ? gateway!.createServer(profile!) : createMcpServer(config);
      await server.connect(transport);
      await transport.handleRequest(request, response, await readBody(request));
    } catch (error) {
      if (!response.headersSent) {
        sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
      } else if (!response.writableEnded) {
        response.end();
      }
    }
  });
}
