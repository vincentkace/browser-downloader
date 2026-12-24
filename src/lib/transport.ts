import type { BackendConfig, TrafficRoute, TransportConfig } from "./types";

export function resolveDefaultBackendUrl(): string {
  const configured = (import.meta.env.VITE_BACKEND_URL as string | undefined)?.trim();
  if (configured) return configured;
  if (typeof window === "undefined") return "http://localhost:47821";
  if (window.location.port === "5173") return "http://localhost:47821";
  return window.location.origin;
}

export function normalizeBackendUrl(value: string): string {
  const trimmed = value.trim() || resolveDefaultBackendUrl();
  let url: URL;
  try {
    url = new URL(
      trimmed,
      typeof window === "undefined" ? "http://localhost" : window.location.href
    );
  } catch {
    throw new Error("后端地址不是有效 URL。");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("后端地址只支持 HTTP 或 HTTPS。");
  }
  if (url.username || url.password) {
    throw new Error("后端地址中不要写入用户名或密码。");
  }
  url.search = "";
  url.hash = "";
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.toString();
}

export function backendEndpoint(config: BackendConfig, endpoint: string): string {
  const base = normalizeBackendUrl(config.backendUrl);
  return new URL(endpoint.replace(/^\/+/, ""), base).toString();
}

function recordBytes(
  config: BackendConfig,
  url: string,
  route: TrafficRoute,
  bytes: number,
  label?: string
): void {
  try {
    config.onBytes?.({ url, route, bytes, label });
  } catch {
    // Traffic accounting is observational and must not break requests.
  }
}

function countedResponse(
  response: Response,
  url: string,
  route: TrafficRoute,
  config: BackendConfig,
  label?: string
): Response {
  if (!response.body || !config.onBytes) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      recordBytes(config, url, route, value.byteLength, label);
      controller.enqueue(value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    }
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  });
}

export async function directFetch(
  config: BackendConfig,
  url: string,
  init: RequestInit = {},
  label?: string
): Promise<Response> {
  const response = await fetch(url, init);
  return countedResponse(response, url, "direct", config, label);
}

export async function readResponseText(
  response: Response,
  config: BackendConfig,
  route: TrafficRoute,
  label?: string
): Promise<string> {
  const text = await response.text();
  if (!config.onBytes) return text;
  // directFetch already counted streamed chunks; backend JSON is counted here.
  if (route === "gateway") {
    recordBytes(
      config,
      response.url,
      route,
      new TextEncoder().encode(text).byteLength,
      label
    );
  }
  return text;
}

export async function backendJson<T>(
  config: BackendConfig,
  endpoint: string,
  init: RequestInit = {},
  label = "backend"
): Promise<T> {
  const url = backendEndpoint(config, endpoint);
  const response = await fetch(url, {
    ...init,
    credentials: "include",
    headers: {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers
    },
    cache: "no-store"
  });
  const text = await response.text();
  recordBytes(
    config,
    url,
    "gateway",
    new TextEncoder().encode(text).byteLength,
    label
  );
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`后端返回了无法识别的响应（HTTP ${response.status}）。`);
  }
  if (response.status === 401 && typeof window !== "undefined") {
    window.dispatchEvent(new Event("netfetch:unauthorized"));
  }
  if (!response.ok || body.ok === false) {
    throw new Error(body.error || `后端请求失败（HTTP ${response.status}）。`);
  }
  return body as T;
}

export async function checkBackendHealth(
  config: BackendConfig
): Promise<{ ok: boolean; version?: string; detail: string; durationMs: number }> {
  const started = performance.now();
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 5000);
  try {
    const url = backendEndpoint(config, "api/health");
    const response = await fetch(url, { cache: "no-store", signal: controller.signal });
    if (!response.ok) {
      return {
        ok: false,
        detail: `后端返回 HTTP ${response.status}`,
        durationMs: Math.round(performance.now() - started)
      };
    }
    const body = (await response.json()) as { ok?: boolean; version?: string };
    return {
      ok: Boolean(body.ok),
      version: body.version,
      detail: body.ok ? "轻量后端在线" : "后端健康检查未通过",
      durationMs: Math.round(performance.now() - started)
    };
  } catch (error) {
    return {
      ok: false,
      detail:
        error instanceof DOMException && error.name === "AbortError"
          ? "连接后端超时"
          : `无法连接后端：${error instanceof Error ? error.message : String(error)}`,
      durationMs: Math.round(performance.now() - started)
    };
  } finally {
    window.clearTimeout(timer);
  }
}

export function isBackendSameOrigin(config: TransportConfig): boolean {
  if (typeof window === "undefined") return false;
  try {
    return new URL(normalizeBackendUrl(config.backendUrl)).origin === window.location.origin;
  } catch {
    return false;
  }
}
