import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let child: ChildProcess;
const port = 47991;
const base = `http://127.0.0.1:${port}`;
const password = "test-login-password";
let sessionCookie = "";

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Backend did not become ready.");
}

beforeAll(async () => {
  child = spawn(process.execPath, [path.resolve("gateway/server.mjs")], {
    cwd: path.resolve("."),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      APP_LOGIN_PASSWORD: password,
      SESSION_SECRET: "test-session-secret-at-least-32-characters",
      COOKIE_SECURE: "0",
      TRUST_PROXY: "0"
    },
    stdio: "ignore"
  });
  await waitForHealth();
});

afterAll(() => {
  child?.kill();
});

describe("backend API boundary", () => {
  it("exposes health and capabilities without persistence", async () => {
    const response = await fetch(`${base}/api/health`);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.persistence).toBe("none");
    expect(body.capabilities).toContain("docker-resolve");
  });

  it("requires authentication for Git and Docker metadata APIs", async () => {
    const status = await fetch(`${base}/api/auth/status`).then((response) =>
      response.json()
    );
    expect(status).toMatchObject({
      ok: true,
      authEnabled: true,
      authenticated: false
    });

    const gitResponse = await fetch(
      `${base}/api/git/github-commit-meta?owner=octocat&repo=Hello-World&sha=${"a".repeat(40)}`
    );
    expect(gitResponse.status).toBe(401);

    const dockerResponse = await fetch(`${base}/api/docker/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image: "hello-world:latest" })
    });
    expect(dockerResponse.status).toBe(401);
  });

  it("logs in with the configured password and invalidates the session on logout", async () => {
    const wrong = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "wrong-password" })
    });
    expect(wrong.status).toBe(401);

    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get("set-cookie") || "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    sessionCookie = setCookie.split(";")[0];

    const status = await fetch(`${base}/api/auth/status`, {
      headers: { Cookie: sessionCookie }
    }).then((response) => response.json());
    expect(status.authenticated).toBe(true);

    const logout = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: sessionCookie }
    });
    expect(logout.status).toBe(200);

    const afterLogout = await fetch(`${base}/api/auth/status`, {
      headers: { Cookie: sessionCookie }
    }).then((response) => response.json());
    expect(afterLogout.authenticated).toBe(false);
  });

  it("does not expose the old generic URL proxy", async () => {
    const response = await fetch(
      `${base}/api/proxy?url=${encodeURIComponent("https://example.com/")}`
    );
    expect(response.status).toBe(404);
  });

  it("validates GitHub metadata parameters before any upstream call", async () => {
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    });
    sessionCookie = (login.headers.get("set-cookie") || "").split(";")[0];
    const response = await fetch(
      `${base}/api/git/github-commit-meta?owner=bad/owner&repo=Hello-World&sha=abc`,
      { headers: { Cookie: sessionCookie } }
    );
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.ok).toBe(false);
  });

  it("rejects registries outside the allowlist", async () => {
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password })
    });
    sessionCookie = (login.headers.get("set-cookie") || "").split(";")[0];
    const response = await fetch(`${base}/api/docker/check`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: sessionCookie
      },
      body: JSON.stringify({ image: "evil.example/repo:latest" })
    });
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.error).toMatch(/允许列表/);
  });
});
