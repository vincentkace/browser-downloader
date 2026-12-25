import {
  Container,
  GitBranch,
  LockKeyhole,
  LogOut,
  RefreshCw,
  Route,
  Server
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { DockerPanel } from "./components/DockerPanel";
import { GitPanel } from "./components/GitPanel";
import { usePersistentState } from "./hooks/usePersistentState";
import { getAuthStatus, login, logout } from "./lib/auth";
import { normalizeBackendUrl, resolveDefaultBackendUrl } from "./lib/transport";
import type { TransportConfig } from "./lib/types";

type AuthState =
  | { state: "checking" }
  | { state: "authenticated" }
  | { state: "locked" }
  | { state: "error"; message: string };

type TabId = "github" | "bydauto" | "docker";

export default function App() {
  const [backendUrl, setBackendUrl] = usePersistentState<string>(
    "netfetch.backend.url",
    resolveDefaultBackendUrl
  );
  const [auth, setAuth] = useState<AuthState>({ state: "checking" });
  const [authTick, setAuthTick] = useState(0);
  const [password, setPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [tab, setTab] = useState<TabId>("github");

  const config = useMemo<TransportConfig>(
    () => ({ backendUrl }),
    [backendUrl]
  );

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setAuth({ state: "checking" });
      setAuthError("");
      try {
        normalizeBackendUrl(backendUrl);
        const result = await getAuthStatus({ backendUrl });
        if (!cancelled) {
          setAuth({
            state: result.authenticated ? "authenticated" : "locked"
          });
        }
      } catch (error) {
        if (!cancelled) {
          setAuth({
            state: "error",
            message: error instanceof Error ? error.message : String(error)
          });
        }
      }
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [backendUrl, authTick]);

  useEffect(() => {
    const handleUnauthorized = () => {
      setPassword("");
      setAuthError("登录状态已失效，请重新输入密码。");
      setAuth({ state: "locked" });
    };
    window.addEventListener("netfetch:unauthorized", handleUnauthorized);
    return () =>
      window.removeEventListener("netfetch:unauthorized", handleUnauthorized);
  }, []);

  async function handleLogin(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!password || authBusy) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      normalizeBackendUrl(backendUrl);
      const result = await login({ backendUrl }, password);
      setPassword("");
      setAuth({
        state: result.authenticated ? "authenticated" : "locked"
      });
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleLogout() {
    try {
      await logout({ backendUrl });
    } catch {
      // The local gate is cleared even if the network request fails.
    }
    setPassword("");
    setAuthError("");
    setAuth({ state: "locked" });
  }

  if (auth.state !== "authenticated") {
    return (
      <main className="auth-shell">
        <section className="auth-panel" aria-labelledby="auth-heading">
          <div className="auth-brand">
            <div className="brand-mark" aria-hidden="true">
              <Route size={23} />
            </div>
            <div>
              <div className="brand-name">NetFetch</div>
              <div className="auth-brand-sub">Git 与 Docker 浏览器下载工具</div>
            </div>
          </div>

          <div className="auth-heading">
            <LockKeyhole size={22} aria-hidden="true" />
            <div>
              <h1 id="auth-heading">登录后才能开始 Clone</h1>
              <p>密码仅发送到当前配置的后端，登录凭据保存在 HttpOnly Cookie 中。</p>
            </div>
          </div>

          <form className="auth-form" onSubmit={handleLogin}>
            <label htmlFor="auth-backend-url">后端地址</label>
            <div className="auth-input-wrap">
              <Server size={17} aria-hidden="true" />
              <input
                id="auth-backend-url"
                type="url"
                value={backendUrl}
                onChange={(event) => setBackendUrl(event.target.value)}
                placeholder="https://netfetch.vincentkace.dpdns.org"
                spellCheck={false}
                autoComplete="url"
              />
            </div>

            <label htmlFor="login-password">登录密码</label>
            <div className="auth-input-wrap">
              <LockKeyhole size={17} aria-hidden="true" />
              <input
                id="login-password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="请输入访问密码"
                autoComplete="current-password"
                autoFocus
              />
            </div>

            {(authError || auth.state === "error") && (
              <p className="auth-error" role="alert">
                {authError ||
                  (auth.state === "error" ? auth.message : "")}
              </p>
            )}

            <button
              type="submit"
              className="primary-button auth-submit"
              disabled={
                authBusy || auth.state === "checking" || !password.trim()
              }
            >
              {authBusy ? (
                <RefreshCw size={17} className="spin" aria-hidden="true" />
              ) : (
                <LockKeyhole size={17} aria-hidden="true" />
              )}
              {auth.state === "checking"
                ? "正在连接后端"
                : authBusy
                  ? "正在登录"
                  : "登录"}
            </button>
          </form>

          {auth.state === "error" && (
            <button
              type="button"
              className="secondary-button auth-retry"
              onClick={() => setAuthTick((value) => value + 1)}
            >
              <RefreshCw size={16} aria-hidden="true" />
              重新检测后端
            </button>
          )}
        </section>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <Route size={23} />
          </div>
          <div>
            <div className="brand-name">NetFetch</div>
            <div className="brand-sub">浏览器 Git 与 Docker 下载工具</div>
          </div>
        </div>
        <nav className="tab-nav" aria-label="功能导航">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "github"}
            className={tab === "github" ? "active" : ""}
            onClick={() => setTab("github")}
          >
            <GitBranch size={17} aria-hidden="true" />
            GitHub
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "bydauto"}
            className={tab === "bydauto" ? "active" : ""}
            onClick={() => setTab("bydauto")}
          >
            <Server size={17} aria-hidden="true" />
            bydauto-gitpub
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "docker"}
            className={tab === "docker" ? "active" : ""}
            onClick={() => setTab("docker")}
          >
            <Container size={17} aria-hidden="true" />
            Docker Pull
          </button>
        </nav>
        <button
          type="button"
          className="logout-button"
          onClick={handleLogout}
          aria-label="退出登录"
          title="退出登录"
        >
          <LogOut size={17} aria-hidden="true" />
          <span>退出</span>
        </button>
      </header>

      <main className={tab === "docker" ? "page-shell" : "clone-page-shell"}>
        {tab === "docker" ? (
          <DockerPanel config={config} />
        ) : (
          <GitPanel key={tab} provider={tab} config={config} />
        )}
      </main>
    </div>
  );
}
