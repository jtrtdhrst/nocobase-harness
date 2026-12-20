import { createServer, type Server } from "node:http";

export function startStubNocoBase(port = 0): Promise<Server> {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };

    switch (path) {
      case "/main/api/healthz":
        return json(200, { ok: true, app: { name: "main", basePath: "/main" }, basePath: "/main" });
      case "/main/api/swagger":
        return json(200, { swagger: "2.0", info: { title: "NocoBase stub", version: "3" }, paths: {} });
      case "/main/api/users": {
        const page = Number(url.searchParams.get("page"));
        const pageSize = Number(url.searchParams.get("pageSize"));
        if (request.method !== "GET" || page !== 999999 || pageSize !== 1) {
          return json(400, { error: "The E2E users probe must request an empty out-of-range page" });
        }
        return json(200, { data: [], meta: { page, pageSize, total: 0 } });
      }
      case "/main/api/e2e-echo": {
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks).toString("utf8");
        let body: unknown;
        if (rawBody) {
          try {
            body = JSON.parse(rawBody);
          } catch {
            return json(400, { error: "E2E probe body must be valid JSON" });
          }
        }
        return json(200, {
          method: request.method,
          query: Object.fromEntries(url.searchParams),
          ...(body === undefined ? {} : { body }),
        });
      }
      default:
        return json(404, { error: `No stub route for ${path}` });
    }
  });

  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}
