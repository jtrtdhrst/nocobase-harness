import { apiBaseUrl, type HarnessConfig } from "./config.js";

export type NocoBaseMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface NocoBaseRequest {
  method?: NocoBaseMethod;
  path: string;
  body?: Record<string, unknown>;
}

export interface NocoBaseResponse {
  ok: boolean;
  status: number;
  url: string;
  data?: unknown;
  error?: string;
}

export class NocoBaseClient {
  private token?: string;

  constructor(
    private readonly config: HarnessConfig,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  ) {}

  async request(request: NocoBaseRequest): Promise<NocoBaseResponse> {
    const path = request.path.trim().replace(/^\/+/, "").replace(/^api\//, "");
    const url = `${apiBaseUrl(this.config)}/${path}`;
    const headers: Record<string, string> = { Accept: "application/json" };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      if (this.config.apiKey) {
        headers["X-API-Key"] = this.config.apiKey;
      } else if (this.token) {
        headers.Authorization = `Bearer ${this.token}`;
      } else if (this.config.username && this.config.password) {
        const token = await this.signIn(controller.signal);
        if (token) headers.Authorization = `Bearer ${token}`;
      }
      if (request.body !== undefined) headers["Content-Type"] = "application/json";

      const response = await this.fetchImpl(url, {
        method: request.method ?? "GET",
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        signal: controller.signal,
      });
      const text = await response.text();
      let data: unknown = text;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        // Keep the raw body when the endpoint does not return JSON.
      }
      return {
        ok: response.ok,
        status: response.status,
        url,
        ...(response.ok ? { data } : { error: typeof data === "string" ? data : JSON.stringify(data) }),
      };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        url,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  health(): Promise<NocoBaseResponse> {
    return this.request({ path: "healthz" });
  }

  private async signIn(signal: AbortSignal): Promise<string | undefined> {
    const url = `${apiBaseUrl(this.config)}/auth:signIn`;
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ username: this.config.username, password: this.config.password }),
        signal,
      });
      if (!response.ok) return undefined;
      const body = (await response.json()) as { data?: { token?: string } };
      this.token = typeof body.data?.token === "string" && body.data.token.length > 0 ? body.data.token : undefined;
      return this.token;
    } catch {
      return undefined;
    }
  }
}
