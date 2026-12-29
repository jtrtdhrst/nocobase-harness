import assert from "node:assert/strict";
import test from "node:test";
import { NocoBaseClient, loadConfig } from "./server.mjs";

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
