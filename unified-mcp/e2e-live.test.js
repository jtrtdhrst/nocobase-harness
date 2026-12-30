'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FatalProbeError,
  accessCredentialNames,
  cloudflareAccessHeaders,
  parseHealthPayload,
  targetProfile,
} = require('./e2e-live');

const coolifyUrl = 'https://coolify-mcp.example.test/mcp';
const nocobaseUrl = 'https://mcp-nocobase.example.test/mcp';

test('live E2E selects Cloudflare Access credentials for each host', () => {
  const env = {
    COOLIFY_MCP_CF_ACCESS_CLIENT_ID: 'coolify-test-id',
    COOLIFY_MCP_CF_ACCESS_CLIENT_SECRET: 'coolify-test-secret',
    NOCOBASE_MCP_CF_ACCESS_CLIENT_ID: 'nocobase-test-id',
    NOCOBASE_MCP_CF_ACCESS_CLIENT_SECRET: 'nocobase-test-secret',
  };

  assert.equal(targetProfile(coolifyUrl), 'coolify');
  assert.equal(targetProfile(nocobaseUrl), 'nocobase');
  assert.deepEqual(accessCredentialNames(nocobaseUrl), {
    clientId: 'NOCOBASE_MCP_CF_ACCESS_CLIENT_ID',
    clientSecret: 'NOCOBASE_MCP_CF_ACCESS_CLIENT_SECRET',
  });
  assert.deepEqual(cloudflareAccessHeaders(coolifyUrl, { env, requireCredentials: true }), {
    'CF-Access-Client-Id': 'coolify-test-id',
    'CF-Access-Client-Secret': 'coolify-test-secret',
  });
  assert.deepEqual(cloudflareAccessHeaders(nocobaseUrl, { env, requireCredentials: true }), {
    'CF-Access-Client-Id': 'nocobase-test-id',
    'CF-Access-Client-Secret': 'nocobase-test-secret',
  });
});

test('live E2E fails immediately when target-specific Access credentials are absent', () => {
  assert.throws(
    () => cloudflareAccessHeaders(nocobaseUrl, { env: {}, requireCredentials: true }),
    /NOCOBASE_MCP_CF_ACCESS_CLIENT_ID and NOCOBASE_MCP_CF_ACCESS_CLIENT_SECRET/,
  );
});

test('live E2E rejects a non-JSON health response without waiting for rollout timeout', () => {
  assert.throws(
    () => parseHealthPayload('ok', 'coolify-mcp.example.test', 200),
    (error) =>
      error instanceof FatalProbeError &&
      /Unexpected \/healthz response.*expected JSON/.test(error.message),
  );
});

test('live E2E rejects a health response from the wrong service immediately', () => {
  assert.throws(
    () =>
      parseHealthPayload(
        JSON.stringify({ service: 'legacy-mcp' }),
        'coolify-mcp.example.test',
        200,
      ),
    (error) =>
      error instanceof FatalProbeError &&
      /Unexpected \/healthz service.*expected unified-mcp/.test(error.message),
  );
});
