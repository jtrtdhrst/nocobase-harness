import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HarnessConfig } from "./config.js";
import { createMcpServer } from "./server.js";

interface Session {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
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

export function createHttpServer(config: HarnessConfig): Server {
  const sessions = new Map<string, Session>();

  return createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;

    if (path === "/healthz") {
      sendJson(response, 200, {
        ok: true,
        service: "nocobase-harness",
        transport: "http",
        commit: config.commit ?? null,
      });
      return;
    }
    if (path !== config.mcpPath) {
      sendJson(response, 404, { error: "Not found" });
      return;
    }
    if (config.token && request.headers.authorization !== `Bearer ${config.token}`) {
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

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { server, transport });
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
        },
      });
      const server = createMcpServer(config);
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch (error) {
      if (!response.headersSent) {
        const status = error instanceof SyntaxError ? 400 : 500;
        const message = status === 400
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
}
