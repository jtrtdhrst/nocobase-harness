'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { accessCredentialNames, cloudflareAccessHeaders, targetProfile } = require('./e2e-live');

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

test('live E2E recognizes local gateway alias paths', () => {
  assert.equal(targetProfile('http://127.0.0.1:3108/coolify/mcp'), 'coolify');
  assert.equal(targetProfile('http://127.0.0.1:3108/nocobase/mcp'), 'nocobase');
});
