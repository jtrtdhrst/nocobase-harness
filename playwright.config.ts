import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  use: {
    baseURL: process.env.NOCOBASE_URL ?? "http://nocobase-v3-beta.localhost",
    trace: "on-first-retry",
  },
});
