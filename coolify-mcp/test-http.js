'use strict';

// HTTP gateway E2E smoke test for coolify-mcp.
// Starts http-server.mjs with a placeholder Coolify endpoint (no real Coolify calls except get_mcp_version),
// waits for /healthz, then speaks Streamable HTTP MCP through the gateway.

const { spawn } = require('node:child_process');
const path = require('node:path');

const HOST = '127.0.0.1';
const PORT = Number(process.env.COOLIFY_MCP_E2E_PORT || 18080);
const INTERNAL_PORT = Number(process.env.COOLIFY_MCP_E2E_INTERNAL_PORT || 13108);
const EXTERNAL_URL = process.env.COOLIFY_MCP_E2E_URL;
const BASE = EXTERNAL_URL || `http://${HOST}:${PORT}`;
const EXPECTED_VERSION = require('./package-lock.json').packages['node_modules/@masonator/coolify-mcp'].version;
const PROTOCOL_VERSION = '2025-03-26';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function spawnGateway() {
  const child = spawn(process.execPath, [path.join(__dirname, 'http-server.mjs')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST,
      COOLIFY_BASE_URL: 'http://127.0.0.1:9',
      COOLIFY_ACCESS_TOKEN: 'catalog-smoke-placeholder',
      MCP_PUBLIC_URL: 'https://mcp-coolify.example.com',
      COOLIFY_MCP_INTERNAL_PORT: String(INTERNAL_PORT),
      SUPERGATEWAY_LOG_LEVEL: 'none',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => process.stderr.write(`[gateway] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[gateway] ${chunk}`));
  return child;
}

async function waitForHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'not started';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/healthz`);
      const body = await res.json();
      if (res.status === 200 && body.ok === true && body.service === 'coolify-mcp' && body.transport === 'http') {
        return body;
      }
      lastError = `HTTP ${res.status}: ${JSON.stringify(body)}`;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(300);
  }
  throw new Error(`gateway /healthz did not become ready: ${lastError}`);
}

async function parseRpcResponse(res) {
  const type = res.headers.get('content-type') || '';
  const text = await res.text();
  if (type.includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (let i = dataLines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(dataLines[i]);
      } catch {
        // keep looking for a parseable JSON-RPC message
      }
    }
    throw new Error(`no JSON data in SSE response: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

async function rpc(body, sessionId) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  if (body.id === undefined) headers['mcp-protocol-version'] = PROTOCOL_VERSION;
  else headers['mcp-protocol-version'] = PROTOCOL_VERSION;
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  if (body.id === undefined) {
    await res.text();
    if (!res.ok) throw new Error(`notification failed: HTTP ${res.status}`);
    return { response: res, payload: null };
  }
  const payload = await parseRpcResponse(res);
  if (!res.ok) throw new Error(`RPC ${body.method} failed: HTTP ${res.status} ${JSON.stringify(payload)}`);
  if (payload.error) throw new Error(`RPC ${body.method} error: ${JSON.stringify(payload.error)}`);
  return { response: res, payload };
}

async function main() {
  const child = EXTERNAL_URL ? null : spawnGateway();
  let sessionId;
  try {
    const health = await waitForHealth();
    if (!('commit' in health)) throw new Error('/healthz response is missing commit field');

    const init = await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'coolify-mcp-http-e2e', version: '1.0.0' },
      },
    });
    if (!init.payload.result?.serverInfo?.name) throw new Error('initialize returned no serverInfo');
    sessionId = init.response.headers.get('mcp-session-id') || undefined;

    await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId);

    const listed = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, sessionId);
    const tools = listed.payload.result?.tools;
    if (!Array.isArray(tools) || tools.length < 40) throw new Error(`expected >=40 tools, got ${tools?.length}`);
    const names = new Set(tools.map((tool) => tool.name));
    if (names.size !== tools.length) throw new Error('duplicate tool names in tools/list');
    for (const tool of tools) {
      if (!tool.inputSchema || typeof tool.inputSchema !== 'object' || tool.inputSchema.type !== 'object') {
        throw new Error(`tool ${tool.name} has invalid inputSchema`);
      }
    }

    const versionCall = await rpc(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_mcp_version', arguments: {} },
      },
      sessionId,
    );
    const text = (versionCall.payload.result?.content || []).map((item) => item.text || '').join('');
    if (!text.includes(EXPECTED_VERSION)) {
      throw new Error(`get_mcp_version did not report ${EXPECTED_VERSION}: ${text.slice(0, 200)}`);
    }

    if (sessionId) {
      await fetch(`${BASE}/mcp`, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
      sessionId = undefined;
    }
    console.log(
      `E2E PASS — HTTP gateway healthy, MCP initialized, listed ${tools.length} tools and executed get_mcp_version ${EXPECTED_VERSION}`,
    );
  } finally {
    if (sessionId) {
      try {
        await fetch(`${BASE}/mcp`, { method: 'DELETE', headers: { 'mcp-session-id': sessionId } });
      } catch {
        // ignore cleanup failures
      }
    }
    if (child) child.kill();
  }
}

main().catch((error) => {
  console.error(`E2E FAIL: ${error.message}`);
  process.exitCode = 1;
});
