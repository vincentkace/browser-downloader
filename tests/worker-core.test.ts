import { describe, expect, it, vi } from "vitest";
import {
  handleRequest,
  type AuthStore,
  type WorkerEnv
} from "../worker/core";

const password = "test-login-password";
const baseEnv: WorkerEnv = {
  APP_LOGIN_PASSWORD: password,
  SESSION_SECRET: "test-session-secret-at-least-32-characters",
  COOKIE_SECURE: "1",
  SESSION_TTL_SECONDS: "43200",
  ALLOWED_ORIGINS: "",
  BYDAUTO_GITPUB_ORIGIN: "https://gcyim.byd.com:9443",
  ALLOWED_REGISTRY_HOSTS:
    "registry-1.docker.io,ghcr.io,quay.io,gcr.io,registry.k8s.io,cube-sandbox-cn.tencentcloudcr.com,cube-sandbox-image.tencentcloudcr.com",
  ALLOWED_AUTH_HOSTS: "auth.docker.io",
  API_REQUESTS_PER_MINUTE: "60",
  MAX_METADATA_BYTES_PER_HOUR: "20971520",
  MAX_REQUEST_BODY_BYTES: "65536",
  MAX_METADATA_RESPONSE_BYTES: "4194304",
  MAX_CONFIG_BYTES: "2097152",
  MAX_RESOLVE_TOTAL_BYTES: "8388608",
  LOGIN_MAX_ATTEMPTS: "10"
};

class MockAuthStore implements AuthStore {
  sessions = new Map<string, number>();
  loginAttempts = new Map<string, { count: number; resetAt: number }>();

  async createSession(sid: string, exp: number): Promise<void> {
    this.sessions.set(sid, exp);
  }

  async hasSession(sid: string, exp: number): Promise<boolean> {
    return this.sessions.get(sid) === exp;
  }

  async revokeSession(sid: string): Promise<void> {
    this.sessions.delete(sid);
  }

  async reserveLogin(
    ip: string,
    now: number,
    windowMs: number,
    maxAttempts: number
  ): Promise<boolean> {
    let record = this.loginAttempts.get(ip);
    if (!record || record.resetAt <= now) {
      record = { count: 0, resetAt: now + windowMs };
      this.loginAttempts.set(ip, record);
    }
    if (record.count >= maxAttempts) return false;
    record.count += 1;
    return true;
  }

  async clearLogin(ip: string): Promise<void> {
    this.loginAttempts.delete(ip);
  }
}

function request(
  path: string,
  init: RequestInit = {},
  headers: Record<string, string> = {}
): Request {
  return new Request(`https://netfetch.example${path}`, {
    ...init,
    headers: { ...init.headers, ...headers }
  });
}

describe("Cloudflare Worker API", () => {
  it("exposes health without exposing a generic proxy", async () => {
    const store = new MockAuthStore();
    const health = await handleRequest(request("/api/health"), baseEnv, store);
    const body = await health.json();
    expect(health.status).toBe(200);
    expect(body.runtime).toBe("cloudflare-workers");

    const proxy = await handleRequest(
      request("/api/proxy?url=https%3A%2F%2Fexample.com"),
      baseEnv,
      store
    );
    expect(proxy.status).toBe(404);
  });

  it("protects Git and Docker metadata APIs until login", async () => {
    const store = new MockAuthStore();
    const before = await handleRequest(
      request("/api/auth/status"),
      baseEnv,
      store
    ).then((response) => response.json());
    expect(before).toMatchObject({
      authEnabled: true,
      authenticated: false
    });

    const git = await handleRequest(
      request(
        `/api/git/github-commit-meta?owner=octocat&repo=Hello-World&sha=${"a".repeat(40)}`
      ),
      baseEnv,
      store
    );
    expect(git.status).toBe(401);

    const docker = await handleRequest(
      request("/api/docker/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image: "hello-world:latest" })
      }),
      baseEnv,
      store
    );
    expect(docker.status).toBe(401);
  });

  it("logs in, verifies the signed session, and revokes it on logout", async () => {
    const store = new MockAuthStore();
    const wrong = await handleRequest(
      request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "wrong" })
      }),
      baseEnv,
      store
    );
    expect(wrong.status).toBe(401);

    const login = await handleRequest(
      request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password })
      }),
      baseEnv,
      store
    );
    expect(login.status).toBe(200);
    const setCookie = login.headers.get("set-cookie") || "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Secure");
    const cookie = setCookie.split(";")[0];

    const status = await handleRequest(
      request("/api/auth/status", {}, { Cookie: cookie }),
      baseEnv,
      store
    ).then((response) => response.json());
    expect(status.authenticated).toBe(true);

    const invalidMetadata = await handleRequest(
      request(
        "/api/git/github-commit-meta?owner=bad/owner&repo=Hello-World&sha=abc",
        {},
        { Cookie: cookie }
      ),
      baseEnv,
      store
    );
    expect(invalidMetadata.status).toBe(400);

    const logout = await handleRequest(
      request("/api/auth/logout", { method: "POST" }, { Cookie: cookie }),
      baseEnv,
      store
    );
    expect(logout.status).toBe(200);
    expect(store.sessions.size).toBe(0);

    const afterLogout = await handleRequest(
      request("/api/auth/status", {}, { Cookie: cookie }),
      baseEnv,
      store
    ).then((response) => response.json());
    expect(afterLogout.authenticated).toBe(false);
  });

  it("rejects cross-origin browser requests unless explicitly allowed", async () => {
    const store = new MockAuthStore();
    const response = await handleRequest(
      request(
        "/api/health",
        {},
        { Origin: "https://attacker.example" }
      ),
      baseEnv,
      store
    );
    expect(response.status).toBe(403);
  });

  it("restricts Smart HTTP proxy to authenticated git-upload-pack requests", async () => {
    const store = new MockAuthStore();
    const unauthenticated = await handleRequest(
      request(
        "/api/git/smart-http/github/octocat/Hello-World/info/refs?service=git-upload-pack"
      ),
      baseEnv,
      store
    );
    expect(unauthenticated.status).toBe(401);

    const login = await handleRequest(
      request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password })
      }),
      baseEnv,
      store
    );
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];

    const receivePack = await handleRequest(
      request(
        "/api/git/smart-http/github/octocat/Hello-World/info/refs?service=git-receive-pack",
        {},
        { Cookie: cookie }
      ),
      baseEnv,
      store
    );
    expect(receivePack.status).toBe(400);

    const wrongMethod = await handleRequest(
      request(
        "/api/git/smart-http/github/octocat/Hello-World/git-upload-pack",
        { method: "GET" },
        { Cookie: cookie }
      ),
      baseEnv,
      store
    );
    expect(wrongMethod.status).toBe(405);
  });

  it("forwards a valid GitHub Basic auth header to the fixed upstream", async () => {
    const store = new MockAuthStore();
    const login = await handleRequest(
      request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password })
      }),
      baseEnv,
      store
    );
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
    const originalFetch = globalThis.fetch;
    const upstreamFetch = vi.fn(async () =>
      new Response("001e# service=git-upload-pack\n0000", {
        status: 200,
        headers: {
          "Content-Type": "application/x-git-upload-pack-advertisement"
        }
      })
    );
    globalThis.fetch = upstreamFetch as unknown as typeof fetch;
    try {
      const authorization = `Basic ${Buffer.from(
        "x-access-token:ghp_example"
      ).toString("base64")}`;
      const response = await handleRequest(
        request(
          "/api/git/smart-http/github/octocat/Hello-World/info/refs?service=git-upload-pack",
          {},
          { Cookie: cookie, Authorization: authorization }
        ),
        baseEnv,
        store
      );
      expect(response.status).toBe(200);
      expect(upstreamFetch).toHaveBeenCalledTimes(1);
      const [url, init] = upstreamFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        "https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack"
      );
      expect(new Headers(init.headers).get("authorization")).toBe(authorization);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("routes bydauto-gitpub Smart HTTP to the configured HTTPS upstream", async () => {
    const store = new MockAuthStore();
    const login = await handleRequest(
      request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password })
      }),
      baseEnv,
      store
    );
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
    const originalFetch = globalThis.fetch;
    const upstreamFetch = vi.fn(async () =>
      new Response("Unauthorized\n", {
        status: 401,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "WWW-Authenticate": 'Basic realm="."'
        }
      })
    );
    globalThis.fetch = upstreamFetch as unknown as typeof fetch;
    try {
      const authorization = `Basic ${Buffer.from("user:secret").toString(
        "base64"
      )}`;
      const response = await handleRequest(
        request(
          "/api/git/smart-http/bydauto/ke.jinhong/portal-client-tauri/info/refs?service=git-upload-pack",
          {},
          { Cookie: cookie, Authorization: authorization }
        ),
        baseEnv,
        store
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("x-netfetch-upstream")).toBe("bydauto");
      expect(upstreamFetch).toHaveBeenCalledTimes(1);
      const [url, init] = upstreamFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        "https://gcyim.byd.com:9443/ke.jinhong/portal-client-tauri.git/info/refs?service=git-upload-pack"
      );
      expect(new Headers(init.headers).get("authorization")).toBe(
        authorization
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
