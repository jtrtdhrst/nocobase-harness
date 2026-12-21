import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const BASE_URL = (process.env.COOLIFY_BASE_URL || "").replace(/\/+$/, "");
const ACCESS_TOKEN = process.env.COOLIFY_ACCESS_TOKEN || "";
const PUBLIC_URL = process.env.MCP_PUBLIC_URL || "";
const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || "0.0.0.0";
const INTERNAL_PORT = Number(process.env.COOLIFY_MCP_INTERNAL_PORT || 3108);
const INTERNAL_HOST = "127.0.0.1";
const PUBLIC_PATH = "/mcp";

function resolvePackageFile(packageName, relativePath) {
  const candidates = [];
  try {
    candidates.push(
      path.join(path.dirname(require.resolve(`${packageName}/package.json`)), relativePath),
    );
  } catch {
    // Package exports may block package.json; fall back to node_modules layout.
  }
  candidates.push(path.join(process.cwd(), "node_modules", packageName, relativePath));
  return candidates;
}

function locateFile(label, packageName, relativePath) {
  const candidates = resolvePackageFile(packageName, relativePath);
  for (const candidate of candidates) {
    try {
      return candidate;
    } catch {
      // Continue to the next candidate.
    }
  }
  throw new Error(`Cannot resolve ${label}`);
}

const supergatewayCli = locateFile(
  "supergateway CLI",
  "supergateway",
  "dist/index.js",
);
const coolifyCli = locateFile(
  "Coolify MCP stdio server",
  "@masonator/coolify-mcp",
  "dist/index.js",
);

if (!BASE_URL) {
  console.error("COOLIFY_BASE_URL is required");
  process.exit(1);
}
if (!ACCESS_TOKEN) {
  console.error("COOLIFY_ACCESS_TOKEN is required");
  process.exit(1);
}
if (!PUBLIC_URL && process.env.MCP_ALLOW_INSECURE_HTTP !== "true") {
  console.error("MCP_PUBLIC_URL is required unless MCP_ALLOW_INSECURE_HTTP=true");
  process.exit(1);
}

const child = spawn(
  process.execPath,
  [
    supergatewayCli,
    "--stdio",
    `node ${path.relative(process.cwd(), coolifyCli) || coolifyCli}`,
    "--outputTransport",
    "streamableHttp",
    "--port",
    String(INTERNAL_PORT),
    "--host",
    INTERNAL_HOST,
    "--streamableHttpPath",
    PUBLIC_PATH,
    "--logLevel",
    process.env.SUPERGATEWAY_LOG_LEVEL || "info",
  ],
  {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  },
);

child.stdout?.on("data", (chunk) => process.stdout.write(`[supergateway] ${chunk}`));
child.stderr?.on("data", (chunk) => process.stderr.write(`[supergateway] ${chunk}`));
child.on("exit", (code, signal) => {
  console.error(`supergateway exited (code=${code}, signal=${signal})`);
  process.exit(1);
});
child.on("error", (error) => {
  console.error(`supergateway failed to start: ${error.message}`);
  process.exit(1);
});

function shutdown(signal) {
  console.error(`received ${signal}, shutting down`);
  child.kill(signal);
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

function probeGateway() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: INTERNAL_HOST, port: INTERNAL_PORT });
    const done = (value) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (req.method === "GET" && requestUrl.pathname === "/healthz") {
    const ready = await probeGateway();
    const payload = {
      ok: ready,
      service: "coolify-mcp",
      transport: "http",
      commit: process.env.SOURCE_COMMIT || process.env.COOLIFY_MCP_COMMIT || null,
    };
    if (!ready) payload.error = "gateway starting";
    writeJson(res, ready ? 200 : 503, payload);
    return;
  }

  const proxyReq = http.request(
    {
      host: INTERNAL_HOST,
      port: INTERNAL_PORT,
      method: req.method,
      path: req.url,
      headers: {
        ...req.headers,
        host: `${INTERNAL_HOST}:${INTERNAL_PORT}`,
      },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on("error", (error) => {
    if (!res.headersSent) {
      writeJson(res, 502, { ok: false, error: `gateway unavailable: ${error.message}` });
    } else {
      res.destroy(error);
    }
  });
  req.on("aborted", () => proxyReq.destroy());
  req.pipe(proxyReq);
});

server.listen(PORT, HOST, () => {
  console.log(`coolify-mcp HTTP gateway listening on http://${HOST}:${PORT}${PUBLIC_PATH}`);
});
