import assert from 'node:assert/strict';

const PROTOCOL_VERSION = '2025-03-26';
const url = process.env.GITHUB_MCP_E2E_URL || 'https://mcp-github.kompaszbiorek.pl/mcp';
const expectCommit = (process.env.E2E_EXPECT_COMMIT || '').trim().toLowerCase();
const requireLive = process.env.E2E_REQUIRE_LIVE === '1';
const pollMs = Number(process.env.E2E_DEPLOY_POLL_MS || 10000);
const timeoutMs = Number(process.env.E2E_DEPLOY_TIMEOUT_MS || 900000);
const probeAttempts = Math.max(1, Number(process.env.E2E_PROBE_ATTEMPTS || 4));
const probeRetryMs = Number(process.env.E2E_PROBE_RETRY_MS || 5000);
const cfHeaders = {};
if (process.env.GITHUB_MCP_CF_ACCESS_CLIENT_ID && process.env.GITHUB_MCP_CF_ACCESS_CLIENT_SECRET) {
  cfHeaders['CF-Access-Client-Id'] = process.env.GITHUB_MCP_CF_ACCESS_CLIENT_ID;
  cfHeaders['CF-Access-Client-Secret'] = process.env.GITHUB_MCP_CF_ACCESS_CLIENT_SECRET;
}
const authorization = `Bearer ${process.env.GITHUB_MCP_E2E_TOKEN || `ghp_${'0'.repeat(36)}`}`;
let sessionId;

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '::1' || hostname === '[::1]' || hostname.startsWith('127.');
}

if (requireLive) {
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'https:', 'E2E_REQUIRE_LIVE requires an https endpoint');
  assert.equal(isLoopback(parsed.hostname), false, 'E2E_REQUIRE_LIVE requires a non-loopback endpoint');
}

function parseBody(text, contentType) {
  if (!text) return null;
  if ((contentType || '').includes('text/event-stream')) {
    const data = text.split(/\r?\n/).filter((line) => line.startsWith('data: ')).map((line) => line.slice(6));
    return data.length ? JSON.parse(data[data.length - 1]) : null;
  }
  return JSON.parse(text);
}

async function post(payload) {
  const headers = {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    authorization,
    'mcp-protocol-version': PROTOCOL_VERSION,
    ...cfHeaders,
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${payload.method}: ${text.slice(0, 400)}`);
  const nextSession = response.headers.get('mcp-session-id');
  if (nextSession) sessionId = nextSession;
  return parseBody(text, response.headers.get('content-type'));
}

async function callTool(name, args = {}) {
  const response = await post({ jsonrpc: '2.0', id: ++nextId, method: 'tools/call', params: { name, arguments: args } });
  if (response.error) throw new Error(`${name}: ${JSON.stringify(response.error)}`);
  assert.notEqual(response.result?.isError, true, `${name} returned MCP tool error: ${JSON.stringify(response.result)}`);
  const text = (response.result?.content || [])
    .map((item) => (item.type === 'text' ? item.text : item.type === 'resource' && item.resource?.text ? item.resource.text : ''))
    .filter(Boolean)
    .join('\n');
  return text;
}

let nextId = 0;

async function waitForDeployedCommit() {
  if (!expectCommit) return null;
  const healthUrl = new URL('/healthz', url).toString();
  const deadline = Date.now() + timeoutMs;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(healthUrl, { headers: cfHeaders, signal: AbortSignal.timeout(10000) });
      const text = await response.text();
      if (response.ok) {
        const body = JSON.parse(text);
        last = JSON.stringify(body);
        const commit = String(body.commit || '').toLowerCase();
        if (commit && (commit === expectCommit || commit.startsWith(expectCommit) || expectCommit.startsWith(commit))) {
          console.log(`Deployed commit ${commit} confirmed at ${healthUrl}`);
          return body;
        }
      } else {
        last = `HTTP ${response.status} ${text.slice(0, 200)}`;
      }
    } catch (error) {
      last = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Deployed commit ${expectCommit} not confirmed at ${healthUrl} within ${timeoutMs}ms; last=${last}`);
}

async function runProbe() {
  sessionId = undefined;
  nextId = 0;
  const init = await post({
    jsonrpc: '2.0',
    id: ++nextId,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'github-mcp-live-e2e', version: '1.0.0' } },
  });
  assert.ok(init?.result?.serverInfo?.name, 'initialize did not return serverInfo');
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });

  const listed = await post({ jsonrpc: '2.0', id: ++nextId, method: 'tools/list', params: {} });
  const tools = listed?.result?.tools || [];
  const names = tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length, 'tool names are not unique');
  assert.ok(tools.length >= 90, `expected >= 90 tools, got ${tools.length}`);
  for (const tool of tools) {
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} inputSchema is not an object`);
  }

  const me = JSON.parse(await callTool('get_me'));
  assert.equal(me.login, 'jtrtdhrst', `unexpected GitHub login: ${me.login}`);

  const pkg = await callTool('get_file_contents', { owner: 'jtrtdhrst', repo: 'nocobase-harness', path: 'unified-mcp/package.json' });
  assert.ok(pkg.includes('unified-mcp'), 'get_file_contents did not return unified-mcp/package.json content');

  const branches = await callTool('list_branches', { owner: 'jtrtdhrst', repo: 'nocobase-harness', perPage: 100 });
  assert.ok(branches.includes('main'), 'list_branches did not include main');

  const issues = await callTool('list_issues', { owner: 'jtrtdhrst', repo: 'nocobase-harness' });
  assert.ok(issues.length > 0, 'list_issues returned an empty payload');

  const pulls = await callTool('list_pull_requests', { owner: 'jtrtdhrst', repo: 'nocobase-harness' });
  assert.ok(pulls.length > 0, 'list_pull_requests returned an empty payload');

  const search = await callTool('search_repositories', { query: 'repo:jtrtdhrst/nocobase-harness' });
  assert.ok(search.includes('nocobase-harness'), 'search_repositories did not find nocobase-harness');

  if (sessionId) {
    await fetch(url, {
      method: 'DELETE',
      headers: { authorization, 'mcp-protocol-version': PROTOCOL_VERSION, 'mcp-session-id': sessionId, ...cfHeaders },
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
  }

  console.log(`E2E PASS (live) — GitHub MCP ${url}: ${tools.length} tools, calls get_me/get_file_contents/list_branches/list_issues/list_pull_requests/search_repositories`);
}

async function main() {
  await waitForDeployedCommit();
  let lastError;
  for (let attempt = 1; attempt <= probeAttempts; attempt += 1) {
    try {
      await runProbe();
      return;
    } catch (error) {
      lastError = error;
      if (attempt === probeAttempts) break;
      console.error(`E2E retry ${attempt}/${probeAttempts - 1} after transient probe failure: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, probeRetryMs));
    }
  }
  throw lastError;
}

main().catch((error) => {
  console.error(`E2E FAIL: ${error.message}`);
  process.exitCode = 1;
});
