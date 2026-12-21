import { isIP, type AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.js";
import { createHttpServer } from "../src/http.js";
import { failedScenarioNames } from "../src/scenarios.js";
import { startStubNocoBase } from "../tests/fixtures/stub-nocobase.js";

function textOf(result: unknown): string {
  const content = (result as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) throw new Error("Tool result did not contain content");
  const entry = content.find(
    (item: unknown) =>
      typeof item === "object" &&
      item !== null &&
      (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string",
  ) as { text?: string } | undefined;
  if (!entry?.text) throw new Error("Tool result did not contain text content");
  return entry.text;
}

function asArray(result: unknown): unknown[] {
  const parsed = JSON.parse(textOf(result));
  if (!Array.isArray(parsed)) throw new Error("Expected an array in tool result");
  return parsed;
}

function asRecord(result: unknown, label: string): Record<string, unknown> {
  const parsed = JSON.parse(textOf(result));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} did not return an object`);
  }
  return parsed as Record<string, unknown>;
}

function assertRequestPassed(value: Record<string, unknown>, label: string): void {
  if (value.ok !== true || value.status !== 200) {
    throw new Error(`${label} failed: ${JSON.stringify(value)}`);
  }
}

function assertScenarioPasses(text: string, label: string): void {
  const failures = failedScenarioNames([JSON.parse(text)]);
  if (failures.length > 0) throw new Error(`${label} did not pass: ${failures.join(", ")}`);
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

async function waitForDeployedCommit(liveUrl: string, expectedCommit: string): Promise<void> {
  const healthUrl = new URL("/healthz", liveUrl).toString();
  const timeoutMs = positiveIntegerEnv("E2E_DEPLOY_TIMEOUT_MS", 900_000);
  const pollMs = positiveIntegerEnv("E2E_DEPLOY_POLL_MS", 10_000);
  const expected = expectedCommit.trim().toLowerCase();
  const deadline = Date.now() + timeoutMs;
  let lastObservation = "no response";

  while (Date.now() < deadline) {
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) {
        lastObservation = `HTTP ${response.status}`;
      } else {
        const body = (await response.json()) as { commit?: unknown };
        const deployed = typeof body.commit === "string" ? body.commit.toLowerCase() : null;
        if (deployed === expected) {
          console.log(`Deployed commit ${expected} confirmed at ${healthUrl}`);
          return;
        }
        lastObservation = deployed ? `deployed commit ${deployed}` : "healthz did not report a commit";
      }
    } catch (error) {
      lastObservation = error instanceof Error ? error.message : String(error);
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  }

  throw new Error(
    `Timed out after ${timeoutMs} ms waiting for ${healthUrl} to report commit ${expected}; last observation: ${lastObservation}.`,
  );
}

async function main(): Promise<void> {
  const liveUrl = process.env.HARNESS_URL?.trim();
  if (process.env.E2E_REQUIRE_LIVE === "1") {
    if (!liveUrl) {
      throw new Error("E2E_REQUIRE_LIVE=1 requires HARNESS_URL; refusing to run against the local stub.");
    }
    let parsedLiveUrl: URL;
    try {
      parsedLiveUrl = new URL(liveUrl);
    } catch {
      throw new Error("HARNESS_URL must be an absolute HTTP(S) URL when E2E_REQUIRE_LIVE=1.");
    }
    if (!["http:", "https:"].includes(parsedLiveUrl.protocol)) {
      throw new Error("HARNESS_URL must use HTTP or HTTPS when E2E_REQUIRE_LIVE=1.");
    }
    const hostname = parsedLiveUrl.hostname.toLowerCase().replace(/\.$/, "");
    const ip = hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
    const isLoopback =
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      (isIP(ip) === 4 && ip.startsWith("127.")) ||
      ip === "0.0.0.0" ||
      (isIP(ip) === 6 && (ip === "::1" || ip === "::"));
    if (isLoopback) {
      throw new Error("HARNESS_URL must point to a deployed host when E2E_REQUIRE_LIVE=1.");
    }
  }
  const expectedCommit = process.env.E2E_EXPECT_COMMIT?.trim();
  if (expectedCommit) {
    if (!liveUrl) {
      throw new Error("E2E_EXPECT_COMMIT requires HARNESS_URL pointing to the deployed MCP endpoint.");
    }
    await waitForDeployedCommit(liveUrl, expectedCommit);
  }
  const externalBase = process.env.NOCOBASE_URL;
  const stub = liveUrl || externalBase ? undefined : await startStubNocoBase(0);
  const stubAddress = stub?.address() as AddressInfo | undefined;
  const config = loadConfig({
    ...process.env,
    NOCOBASE_URL: externalBase ?? `http://127.0.0.1:${stubAddress?.port}`,
    NOCOBASE_BASE_PATH: externalBase ? (process.env.NOCOBASE_BASE_PATH ?? "/main") : "/main",
  });

  const harness = createHttpServer(config);
  await new Promise<void>((resolve) => harness.listen(0, "127.0.0.1", resolve));
  const harnessAddress = harness.address() as AddressInfo;
  const url = liveUrl ?? `http://127.0.0.1:${harnessAddress.port}${config.mcpPath}`;

  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: config.token
      ? { headers: { Authorization: `Bearer ${config.token}` } }
      : undefined,
  });
  const client = new Client({ name: "nocobase-harness-e2e", version: "0.1.0" });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const expected = [
      "nocobase_health",
      "nocobase_request",
      "list_e2e_scenarios",
      "run_e2e_scenario",
      "run_all_e2e_scenarios",
    ];
    const names = tools.map((tool) => tool.name).sort();
    if (JSON.stringify(names) !== JSON.stringify([...expected].sort())) {
      throw new Error(`Unexpected MCP tool set: ${names.join(", ")}`);
    }

    const listed = asArray(await client.callTool({ name: "list_e2e_scenarios", arguments: {} }));
    const scenarioNames = listed.map((entry) => (entry as { name?: string }).name);
    const expectedScenarios = ["health", "api-document", "users"];
    if (JSON.stringify(scenarioNames) !== JSON.stringify(expectedScenarios)) {
      throw new Error(`Unexpected E2E scenario set: ${scenarioNames.join(", ")}`);
    }

    const health = asRecord(await client.callTool({ name: "nocobase_health", arguments: {} }), "nocobase_health");
    assertRequestPassed(health, "nocobase_health");

    const apiRequest = asRecord(
      await client.callTool({ name: "nocobase_request", arguments: { path: "healthz" } }),
      "nocobase_request GET",
    );
    assertRequestPassed(apiRequest, "nocobase_request GET");

    const selected = process.env.E2E_SCENARIO;
    if (selected) {
      for (const name of new Set(["health", selected])) {
        const scenarioText = textOf(
          await client.callTool({ name: "run_e2e_scenario", arguments: { name } }),
        );
        assertScenarioPasses(scenarioText, `Scenario ${name}`);
      }
    } else {
      for (const name of expectedScenarios) {
        const scenarioText = textOf(
          await client.callTool({ name: "run_e2e_scenario", arguments: { name } }),
        );
        assertScenarioPasses(scenarioText, `Scenario ${name}`);
      }
      const allText = textOf(await client.callTool({ name: "run_all_e2e_scenarios", arguments: {} }));
      const failures = failedScenarioNames(JSON.parse(allText));
      if (failures.length > 0) {
        throw new Error(`Full E2E run failed for: ${failures.join(", ")}`);
      }
    }

    const localStub = !liveUrl && !externalBase;
    let writeMethodCount = 0;
    if (localStub) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const body = { probe: "nocobase-harness-e2e", method };
        const result = asRecord(
          await client.callTool({
            name: "nocobase_request",
            arguments: { method, path: "e2e-echo?source=mcp", body },
          }),
          `nocobase_request ${method}`,
        );
        assertRequestPassed(result, `nocobase_request ${method}`);
        const data = result.data as { method?: string; query?: Record<string, string>; body?: unknown } | undefined;
        if (data?.method !== method || data.query?.source !== "mcp" || JSON.stringify(data.body) !== JSON.stringify(body)) {
          throw new Error(`nocobase_request ${method} did not preserve the request: ${JSON.stringify(result)}`);
        }
        writeMethodCount += 1;
      }

      const missing = asRecord(
        await client.callTool({ name: "nocobase_request", arguments: { path: "missing-e2e-route" } }),
        "nocobase_request 404",
      );
      if (missing.ok !== false || missing.status !== 404) {
        throw new Error(`nocobase_request did not preserve the 404 response: ${JSON.stringify(missing)}`);
      }
    }

    const mode = liveUrl ? "(live)" : externalBase ? "(local harness, real NocoBase)" : "(local stub)";
    console.log(
      `E2E PASS ${mode} — ${expected.length} tools, ${listed.length} scenarios, ${writeMethodCount} isolated write-method probes`,
    );
  } finally {
    await client.close();
    await new Promise<void>((resolve) => harness.close(() => resolve()));
    if (stub) await new Promise<void>((resolve) => stub.close(() => resolve()));
  }
}

main().catch((error: unknown) => {
  console.error(`E2E FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
