import { createServer, type Server } from "node:http";

export function startStubNocoBase(port = 0): Promise<Server> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };

    switch (path) {
      case "/main/api/healthz":
        return json(200, { ok: true, app: { name: "main", basePath: "/main" }, basePath: "/main" });
      case "/main/api/swagger":
        return json(200, { swagger: "2.0", info: { title: "NocoBase stub", version: "3" }, paths: {} });
      case "/main/api/collections:list":
        return json(200, { data: [{ name: "users" }] });
      case "/main/api/users:list":
        return json(200, { data: [{ id: 1, nickname: "stub" }] });
      default:
        return json(404, { error: `No stub route for ${path}` });
    }
  });

  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}
