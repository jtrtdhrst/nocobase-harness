'use strict';

// Live E2E probe for the deployed unified Coolify + NocoBase MCP endpoint.
const assert = require('node:assert');

const PROTOCOL_VERSION = '2025-03-26';
const coolifyUrl = process.env.COOLIFY_MCP_E2E_URL || 'https://coolify-mcp.kompaszbiorek.pl/mcp';
const nocobaseUrl = process.env.NOCOBASE_MCP_E2E_URL || 'https://mcp-nocobase.kompaszbiorek.pl/mcp';
const expectCommit = (process.env.E2E_EXPECT_COMMIT || '').toLowerCase();
const requireLive = process.env.E2E_REQUIRE_LIVE === '1';
const pollMs = Number(process.env.E2E_DEPLOY_POLL_MS || 10000);
const timeoutMs = Number(process.env.E2E_DEPLOY_TIMEOUT_MS || 900000);
const probeAttempts = Number(process.env.E2E_PROBE_ATTEMPTS || 4);
const probeRetryMs = Number(process.env.E2E_PROBE_RETRY_MS || 5000);

const authToken = process.env.COOLIFY_MCP_E2E_TOKEN || 'coolify-live-e2e-token';

let nextId = 1;
let sessionId = null;

function targetProfile(targetUrl = coolifyUrl) {
  const parsed = endpoint(targetUrl);
  const host = parsed.hostname.toLowerCase();
  if (host.startsWith('mcp-nocobase.')) return 'nocobase';
  if (host.startsWith('coolify-mcp.')) return 'coolify';
  if (/^\/(?:nocobase)(?:\/|$)/.test(parsed.pathname)) return 'nocobase';
  if (/^\/(?:coolify)(?:\/|$)/.test(parsed.pathname)) return 'coolify';
  return 'all';
}

function accessCredentialNames(targetUrl) {
  const prefix = targetProfile(targetUrl) === 'nocobase' ? 'NOCOBASE_MCP' : 'COOLIFY_MCP';
  return {
    clientId: `${prefix}_CF_ACCESS_CLIENT_ID`,
    clientSecret: `${prefix}_CF_ACCESS_CLIENT_SECRET`,
  };
}

function cloudflareAccessHeaders(targetUrl = coolifyUrl, options = {}) {
  const env = options.env || process.env;
  const requireCredentials = options.requireCredentials ?? requireLive;
  const names = accessCredentialNames(targetUrl);
  const clientId = env[names.clientId];
  const clientSecret = env[names.clientSecret];

  if (requireCredentials && (!clientId || !clientSecret)) {
    throw new Error(
      `Missing Cloudflare Access service-token credentials for ${endpoint(targetUrl).hostname}; set ${names.clientId} and ${names.clientSecret}.`,
    );
  }

  const headers = {};
  if (clientId) headers['CF-Access-Client-Id'] = clientId;
  if (clientSecret) headers['CF-Access-Client-Secret'] = clientSecret;
  return headers;
}

function endpoint(targetUrl = coolifyUrl) {
  const parsed = new URL(targetUrl);
  if (requireLive) {
    assert.equal(parsed.protocol, 'https:', 'E2E_REQUIRE_LIVE=1 requires an https MCP URL');
    const host = parsed.hostname.toLowerCase();
    assert.ok(
      host !== 'localhost' && host !== '::1' && !host.startsWith('127.') && !host.endsWith('.localhost'),
      `E2E_REQUIRE_LIVE=1 requires a deployed MCP host, got ${parsed.hostname}`,
    );
  }
  return parsed;
}

function parseBody(text, contentType) {
  if ((contentType || '').includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(dataLines.at(-1) || text);
  }
  return text ? JSON.parse(text) : null;
}

async function post(payload, targetUrl = coolifyUrl) {
  const headers = {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    authorization: `Bearer ${authToken}`,
    'mcp-protocol-version': PROTOCOL_VERSION,
    ...cloudflareAccessHeaders(targetUrl),
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const response = await fetch(endpoint(targetUrl), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const responseSession = response.headers.get('mcp-session-id');
  if (responseSession) sessionId = responseSession;
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${payload.method}: ${text.slice(0, 500)}`);
  }
  if (!text) return null;
  return parseBody(text, response.headers.get('content-type'));
}

async function callTool(name, args, targetUrl = coolifyUrl) {
  const response = await post({
    jsonrpc: '2.0',
    id: nextId++,
    method: 'tools/call',
    params: { name, arguments: args || {} },
  }, targetUrl);
  if (response?.error) throw new Error(`tools/call ${name} failed: ${response.error.message}`);
  const result = response.result;
  assert.ok(result, `tools/call ${name} returned no result`);
  assert.notEqual(result.isError, true, `tools/call ${name} returned an error: ${JSON.stringify(result.content)}`);
  const text = result.content?.find((item) => item.type === 'text')?.text || '';
  assert.ok(text.trim().length > 0, `tools/call ${name} returned empty text`);
  return text;
}

function healthEndpoint(targetUrl) {
  const parsed = endpoint(targetUrl);
  const localProfile = parsed.pathname.match(/^\/(coolify|nocobase)(?=\/|$)/)?.[1];
  return new URL(localProfile ? `/${localProfile}/healthz` : "/healthz", parsed);
}

async function fetchHealth(targetUrl) {
  const response = await fetch(healthEndpoint(targetUrl), { headers: cloudflareAccessHeaders(targetUrl) });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GET /healthz returned HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    const contentType = response.headers.get("content-type") || "unknown content type";
    throw new Error(`GET /healthz returned non-JSON (HTTP ${response.status}, ${contentType}): ${text.slice(0, 200)}`);
  }
}

async function waitForDeployedCommit(targetUrl = coolifyUrl) {
  if (!expectCommit) return;
  const parsed = endpoint(targetUrl);
  const healthUrl = healthEndpoint(targetUrl);
  const cfHeaders = cloudflareAccessHeaders(targetUrl);
  const deadline = Date.now() + timeoutMs;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(healthUrl, { headers: cfHeaders });
      const text = await response.text();
      if (response.ok) {
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          last = `HTTP ${response.status} returned non-JSON (${response.headers.get('content-type') || 'unknown content type'}): ${text.slice(0, 200)}`;
        }
        if (body) {
          const commit = String(body.commit || '').toLowerCase();
          if (body.service === 'unified-mcp' && commit && (commit.startsWith(expectCommit) || expectCommit.startsWith(commit))) {
            return body;
          }
          last = `service=${body.service} commit=${commit || 'missing'} tools=${body.tools}`;
        }
      } else if (response.status === 401 || response.status === 403) {
        const names = accessCredentialNames(targetUrl);
        throw new Error(
          `Cloudflare Access rejected ${parsed.hostname} (HTTP ${response.status}); verify ${names.clientId} and ${names.clientSecret}.`,
        );
      } else {
        last = `HTTP ${response.status}: ${text.slice(0, 200)}`;
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Cloudflare Access rejected ')) throw error;
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Timed out waiting for unified-mcp commit ${expectCommit}: ${last}`);
}

async function runProbe(targetUrl = coolifyUrl) {
  const postToTarget = (payload) => post(payload, targetUrl);
  const call = (name, args) => callTool(name, args, targetUrl);
  const profile = targetProfile(targetUrl);
  const health = await fetchHealth(targetUrl);
  assert.equal(health.service, 'unified-mcp');
  assert.equal(health.profile, profile);
  const expectedTools = { coolify: 46, nocobase: 34, all: 80 }[profile];
  assert.equal(health.tools, expectedTools, `expected ${expectedTools} tools for profile ${profile}, got ${health.tools}`);
  assert.ok(Array.isArray(health.upstreams) && health.upstreams.length > 0);
  for (const upstream of health.upstreams) {
    assert.equal(upstream.connected, true, `upstream ${upstream.name} is disconnected`);
  }

  const initialized = await postToTarget({
    jsonrpc: '2.0',
    id: nextId++,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'unified-mcp-live-e2e', version: '1.0.0' },
    },
  });
  assert.ok(initialized?.result?.serverInfo?.name, 'initialize should return server info');
  await postToTarget({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

  const listed = await postToTarget({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} });
  const tools = listed?.result?.tools;
  assert.ok(Array.isArray(tools), 'tools/list should return tools');
  assert.equal(tools.length, expectedTools, `expected ${expectedTools} tools, got ${tools.length}`);
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length, 'tool names should be unique');
  assert.ok(tools.every((tool) => tool.inputSchema && tool.inputSchema.type === 'object'));
  const namespaces = {
    coolify: ['coolify__'],
    nocobase: ['nocobase__', 'harness__'],
    all: ['coolify__', 'nocobase__', 'harness__'],
  }[profile];
  for (const namespace of namespaces) {
    assert.ok(tools.some((tool) => tool.name.startsWith(namespace)), `missing ${namespace} tools`);
  }
  for (const tool of tools) {
    assert.ok(namespaces.some((namespace) => tool.name.startsWith(namespace)), `unexpected tool ${tool.name} in profile ${profile}`);
  }

  if (profile !== 'nocobase') {
    assert.match(await call('coolify__get_mcp_version'), /3\.10\.2/);
    assert.ok((await call('coolify__get_version')).trim().length > 0);
    assert.ok((await call('coolify__get_infrastructure_overview')).trim().length > 0);
    assert.ok((await call('coolify__find_issues')).trim().length > 0);
    assert.ok((await call('coolify__list_applications')).trim().length > 0);
    assert.ok((await call('colify.system', { action: 'health' })).trim().length > 0);
  }
  let harnessScenarioCount = 0;
  if (profile !== 'coolify') {
    assert.ok((await call('nocobase__issue_status_list')).trim().length > 0);
    assert.ok((await call('nocobase.studio_overview', {})).trim().length > 0);
    const legacyRun = JSON.parse(await call('run', { args: ['whoami', '--json'], timeout: 60000 }));
    assert.equal(legacyRun.exitCode, 0, `legacy run failed: ${legacyRun.stderr || legacyRun.stdout}`);
    const identity = JSON.parse(legacyRun.stdout);
    assert.equal(identity.ok, true, `legacy run returned an unsuccessful NocoBase response: ${legacyRun.stdout}`);
    const connectorRun = JSON.parse(
      await call('nocobase.run', { args: ['whoami', '--json'], timeout: 60000 }),
    );
    assert.equal(
      connectorRun.exitCode,
      0,
      `dotted connector run failed: ${connectorRun.stderr || connectorRun.stdout}`,
    );
    const connectorIdentity = JSON.parse(connectorRun.stdout);
    assert.equal(
      connectorIdentity.ok,
      true,
      `dotted connector run returned an unsuccessful NocoBase response: ${connectorRun.stdout}`,
    );
    const scenarios = JSON.parse(await call('harness__list_e2e_scenarios'));
    assert.ok(Array.isArray(scenarios) && scenarios.length >= 3);
    assert.ok(
      scenarios.every(
        (scenario) =>
          typeof scenario.description === 'string' && scenario.description.startsWith('GET '),
      ),
      'live E2E only runs registered read-only GET scenarios',
    );
    const scenarioResults = JSON.parse(await call('harness__run_all_e2e_scenarios'));
    assert.ok(Array.isArray(scenarioResults), 'run_all_e2e_scenarios should return an array');
    assert.equal(
      scenarioResults.length,
      scenarios.length,
      `expected ${scenarios.length} scenario results, got ${scenarioResults.length}`,
    );
    let skippedScenarioCount = 0;
    for (const result of scenarioResults) {
      if (result.skipped === true) {
        skippedScenarioCount += 1;
        const reason = result.error || result.reason || "required NocoBase API authentication is not configured";
        if (requireLive) {
          throw new Error(`harness scenario ${result.name} was skipped: ${reason}; configure NOCOBASE_API_KEY or NB_STUDIO_API_KEY, or both NOCOBASE_USERNAME and NOCOBASE_PASSWORD in the workflow secrets`);
        }
        console.log(`SKIP harness scenario ${result.name}: ${reason}`);
        continue;
      }
      assert.equal(
        result.ok,
        true,
        `harness scenario ${result.name} failed: ${JSON.stringify(result.steps || result)}`,
      );
      harnessScenarioCount += 1;
    }
    if (skippedScenarioCount) console.log(`SKIP ${skippedScenarioCount} live harness scenarios`);
  }

  if (sessionId) {
    await fetch(endpoint(targetUrl), {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${authToken}`,
        'mcp-protocol-version': PROTOCOL_VERSION,
        'mcp-session-id': sessionId,
        ...cloudflareAccessHeaders(targetUrl),
      },
    }).catch(() => {});
  }
  console.log(
    `E2E PASS - unified-mcp profile ${profile}: ${tools.length} tools, commit ${health.commit || 'unknown'}${profile === 'coolify' ? '' : `, ${harnessScenarioCount} read-only harness scenarios passed`}`,
  );
}

async function main() {
  for (const targetUrl of [coolifyUrl, nocobaseUrl]) {
    await waitForDeployedCommit(targetUrl);
    let lastError;
    for (let attempt = 1; attempt <= probeAttempts; attempt += 1) {
      sessionId = null;
      try {
        await runProbe(targetUrl);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < probeAttempts) {
          await new Promise((resolve) => setTimeout(resolve, probeRetryMs));
        }
      }
    }
    if (lastError) throw lastError;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`E2E FAIL â€” ${error instanceof Error ? error.stack || error.message : String(error)}`);
    process.exitCode = 1;
  });
}

module.exports = { accessCredentialNames, cloudflareAccessHeaders, targetProfile };
