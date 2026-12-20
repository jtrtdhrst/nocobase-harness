import { type AddressInfo } from "node:net";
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

function assertScenarioPasses(text: string, label: string): void {
  const failures = failedScenarioNames([JSON.parse(text)]);
  if (failures.length > 0) throw new Error(`${label} did not pass: ${failures.join(", ")}`);
}

async function main(): Promise<void> {
  const liveUrl = process.env.HARNESS_URL;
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
    const names = tools.map((tool) => tool.name);
    const expected = [
      "nocobase_health",
      "nocobase_request",
      "list_e2e_scenarios",
      "run_e2e_scenario",
      "run_all_e2e_scenarios",
    ];
    for (const name of expected) {
      if (!names.includes(name)) throw new Error(`Missing MCP tool: ${name}`);
    }

    const directHealth = JSON.parse(
      textOf(await client.callTool({ name: "nocobase_health", arguments: {} })),
    ) as { ok?: boolean; status?: number };
    if (!directHealth.ok || directHealth.status !== 200) {
      throw new Error(`nocobase_health failed with status ${directHealth.status ?? "unknown"}`);
    }

    const requestHealth = JSON.parse(
      textOf(
        await client.callTool({
          name: "nocobase_request",
          arguments: { method: "GET", path: "healthz" },
        }),
      ),
    ) as { ok?: boolean; status?: number };
    if (!requestHealth.ok || requestHealth.status !== 200) {
      throw new Error(`nocobase_request healthz failed with status ${requestHealth.status ?? "unknown"}`);
    }

    const listed = asArray(await client.callTool({ name: "list_e2e_scenarios", arguments: {} }));
    if (!listed.some((entry) => (entry as { name?: string }).name === "health")) {
      throw new Error("list_e2e_scenarios did not report the health scenario");
    }

    const scenarioText = textOf(
      await client.callTool({ name: "run_e2e_scenario", arguments: { name: "health" } }),
    );
    assertScenarioPasses(scenarioText, "Health scenario");

    const selected = process.env.E2E_SCENARIO;
    if (selected) {
      const selectedText = textOf(
        await client.callTool({ name: "run_e2e_scenario", arguments: { name: selected } }),
      );
      assertScenarioPasses(selectedText, `Scenario ${selected}`);
    } else {
      const allText = textOf(await client.callTool({ name: "run_all_e2e_scenarios", arguments: {} }));
      const failures = failedScenarioNames(JSON.parse(allText));
      if (failures.length > 0) {
        throw new Error(`Full E2E run failed for: ${failures.join(", ")}`);
      }
    }

    const mode = liveUrl ? "(live)" : externalBase ? "(local harness, real NocoBase)" : "(local stub)";
    console.log(`E2E PASS ${mode} — ${expected.length} tools, ${listed.length} scenarios`);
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
