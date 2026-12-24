import { backendEndpoint } from "./transport";
import type { BackendConfig } from "./types";

export interface AuthStatus {
  authEnabled: boolean;
  authenticated: boolean;
}

async function authRequest<T>(
  config: BackendConfig,
  endpoint: string,
  init: RequestInit = {}
): Promise<T> {
  const response = await fetch(backendEndpoint(config, endpoint), {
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
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`后端返回了无法识别的响应（HTTP ${response.status}）。`);
  }
  if (!response.ok || body.ok === false) {
    throw new Error(body.error || `请求失败（HTTP ${response.status}）。`);
  }
  return body as T;
}

export async function getAuthStatus(
  config: BackendConfig
): Promise<AuthStatus> {
  const body = await authRequest<{
    authEnabled?: boolean;
    authenticated?: boolean;
  }>(config, "api/auth/status");
  return {
    authEnabled: Boolean(body.authEnabled),
    authenticated: Boolean(body.authenticated)
  };
}

export async function login(
  config: BackendConfig,
  password: string
): Promise<AuthStatus> {
  const body = await authRequest<{
    authEnabled?: boolean;
    authenticated?: boolean;
  }>(config, "api/auth/login", {
    method: "POST",
    body: JSON.stringify({ password })
  });
  return {
    authEnabled: body.authEnabled !== false,
    authenticated: body.authEnabled === false || Boolean(body.authenticated)
  };
}

export async function logout(config: BackendConfig): Promise<void> {
  await authRequest(config, "api/auth/logout", { method: "POST" });
}
