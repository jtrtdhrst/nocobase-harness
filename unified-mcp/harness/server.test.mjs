import assert from "node:assert/strict";
import test from "node:test";
import { NocoBaseClient, createScenarios, loadConfig } from "./server.mjs";

test("NB_STUDIO_API_KEY authenticates standalone harness API requests", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl;
  let capturedHeaders;

  globalThis.fetch = async (url, options) => {
    capturedUrl = String(url);
    capturedHeaders = options.headers;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [] }),
    };
  };

  try {
    const client = new NocoBaseClient(loadConfig({
      NOCOBASE_URL: "https://noco.example.test",
      NOCOBASE_BASE_PATH: "/main",
      NB_STUDIO_API_KEY: "studio-test-key",
      NOCOBASE_TIMEOUT_MS: "1000",
    }));
    const result = await client.request({ method: "GET", path: "users?pageSize=1" });

    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(capturedUrl, "https://noco.example.test/main/api/users?pageSize=1");
    assert.equal(capturedHeaders["X-API-Key"], "studio-test-key");
    assert.equal(capturedHeaders.Authorization, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("NOCOBASE_API_KEY takes precedence over its Studio alias", () => {
  const config = loadConfig({
    NOCOBASE_API_KEY: "explicit-test-key",
    NB_STUDIO_API_KEY: "studio-test-key",
  });
  assert.equal(config.apiKey, "explicit-test-key");
});

test("auth-required E2E probes report a missing auth context without sending anonymous requests", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
    };
  };

  try {
    const client = new NocoBaseClient(loadConfig({
      NOCOBASE_URL: "https://noco.example.test",
      NOCOBASE_BASE_PATH: "/main",
    }));
    const results = await createScenarios(client).runAllScenarios();

    assert.equal(results[0].ok, true);
    for (const result of results.slice(1)) {
      assert.equal(result.ok, false);
      assert.equal(result.skipped, true);
      assert.equal(result.steps[0].skipped, true);
      assert.match(result.steps[0].detail, /NOCOBASE_API_KEY or NB_STUDIO_API_KEY/);
    }
    assert.deepEqual(calls, ["https://noco.example.test/main/api/healthz"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auth-required E2E probes run when the harness has a configured API key", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options.headers });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [] }),
    };
  };

  try {
    const client = new NocoBaseClient(loadConfig({
      NOCOBASE_URL: "https://noco.example.test",
      NOCOBASE_BASE_PATH: "/main",
      NB_STUDIO_API_KEY: "studio-test-key",
    }));
    const results = await createScenarios(client).runAllScenarios();

    assert.equal(results.every((result) => result.ok), true);
    assert.equal(results.some((result) => result.skipped), false);
    assert.equal(calls.length, 3);
    assert.ok(calls.slice(1).every((call) => call.headers["X-API-Key"] === "studio-test-key"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
