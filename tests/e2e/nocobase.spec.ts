import { expect, test } from "@playwright/test";

const basePath = process.env.NOCOBASE_BASE_PATH ?? "/main";

test("health endpoint reports the application base path", async ({ request }) => {
  const response = await request.get(`${basePath}/api/healthz`);
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  expect(body.ok).toBe(true);
  expect(body.basePath).toBe(basePath);
});

test("API document endpoint is reachable", async ({ request }) => {
  const response = await request.get(`${basePath}/api/swagger`);
  // NocoBase protects the API document: 200 with a key, 401 for anonymous callers.
  expect([200, 401]).toContain(response.status());
});
