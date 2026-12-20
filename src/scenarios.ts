import type { HarnessConfig } from "./config.js";
import { NocoBaseClient, type NocoBaseResponse } from "./nocobase.js";

export interface StepResult {
  name: string;
  ok: boolean;
  status: number;
  detail?: string;
}

export interface ScenarioResult {
  name: string;
  ok: boolean;
  durationMs: number;
  steps: StepResult[];
}

export interface ScenarioContext {
  client: NocoBaseClient;
  config: HarnessConfig;
}

export interface Scenario {
  name: string;
  description: string;
  run(context: ScenarioContext): Promise<StepResult[]>;
}

function step(name: string, response: NocoBaseResponse): StepResult {
  return {
    name,
    ok: response.ok,
    status: response.status,
    detail: response.ok ? undefined : response.error,
  };
}

function endpoint(name: string, description: string, path: string): Scenario {
  return {
    name,
    description,
    run: async ({ client }) => [step(`GET /api/${path}`, await client.request({ path }))],
  };
}

export const scenarios: Scenario[] = [
  {
    name: "health",
    description: "NocoBase healthz endpoint reports the application name and base path",
    run: async ({ client }) => [step("GET /api/healthz", await client.health())],
  },
  endpoint("api-document", "Swagger API document is available", "swagger"),
  endpoint("collections", "Collection list is readable", "collections:list?pageSize=1"),
  endpoint("users", "User list is readable", "users:list?pageSize=1"),
];

export function listScenarios(): Array<{ name: string; description: string }> {
  return scenarios.map(({ name, description }) => ({ name, description }));
}

export async function runScenario(name: string, context: ScenarioContext): Promise<ScenarioResult> {
  const scenario = scenarios.find((candidate) => candidate.name === name);
  const started = Date.now();
  if (!scenario) {
    return {
      name,
      ok: false,
      durationMs: Date.now() - started,
      steps: [{ name: "scenario lookup", ok: false, status: 404, detail: `Unknown scenario: ${name}` }],
    };
  }
  const steps = await scenario.run(context);
  return { name, ok: steps.every((entry) => entry.ok), durationMs: Date.now() - started, steps };
}

export async function runAllScenarios(context: ScenarioContext): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const scenario of scenarios) {
    results.push(await runScenario(scenario.name, context));
  }
  return results;
}

export function failedScenarioNames(results: unknown): string[] {
  if (!Array.isArray(results) || results.length === 0) return ["no scenario results"];

  const failed: string[] = [];
  results.forEach((result, index) => {
    const record = result && typeof result === "object" ? (result as Record<string, unknown>) : undefined;
    const name = typeof record?.name === "string" ? record.name : `scenario ${index + 1}`;
    const steps = record?.steps;
    const hasFailedStep =
      !Array.isArray(steps) || steps.length === 0 || steps.some((entry) => !entry || typeof entry !== "object" || (entry as Record<string, unknown>).ok !== true);
    if (record?.ok !== true || hasFailedStep) failed.push(name);
  });
  return failed;
}
