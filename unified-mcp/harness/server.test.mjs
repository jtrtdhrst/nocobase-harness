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

test("auth-required E2E probes pass when anonymous API requests are explicitly denied", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    const requestUrl = String(url);
    calls.push(requestUrl);
    const status = requestUrl.endsWith("/api/swagger")
      ? 401
      : requestUrl.includes("/api/users?")
        ? 403
        : 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(status === 200 ? { ok: true } : { error: "Authentication required" }),
    };
  };

  try {
    const client = new NocoBaseClient(loadConfig({
      NOCOBASE_URL: "https://noco.example.test",
      NOCOBASE_BASE_PATH: "/main",
    }));
    const results = await createScenarios(client).runAllScenarios();

    assert.equal(results.every((result) => result.ok), true);
    assert.deepEqual(results.slice(1).map((result) => result.steps[0].status), [401, 403]);
    assert.deepEqual(results.slice(1).map((result) => result.steps[0].expectedDenial), [true, true]);
    assert.deepEqual(calls, [
      "https://noco.example.test/main/api/healthz",
      "https://noco.example.test/main/api/swagger",
      "https://noco.example.test/main/api/users?page=999999&pageSize=1",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auth-required E2E probes fail if an anonymous API request is accepted", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ data: [] }),
  });

  try {
    const client = new NocoBaseClient(loadConfig({
      NOCOBASE_URL: "https://noco.example.test",
      NOCOBASE_BASE_PATH: "/main",
    }));
    const results = await createScenarios(client).runAllScenarios();

    assert.equal(results[0].ok, true);
    assert.deepEqual(results.slice(1).map((result) => result.ok), [false, false]);
    assert.ok(results.slice(1).every((result) => /unauthenticated request to be rejected/.test(result.steps[0].detail)));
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
