import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Clock3,
  Download,
  Gauge,
  GitBranch,
  Network,
  Play,
  XCircle
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  BYDAUTO_UPSTREAM_ORIGIN,
  clearGitBundleCache,
  cloneGitBundleSmart,
  cleanupGitBundle,
  triggerGitBundleDownload,
  type GitBundleProgress,
  type SmartGitBundleResult
} from "../lib/git-bundle";
import { formatBytes } from "../lib/format";
import type { TransportConfig } from "../lib/types";

interface GitPanelProps {
  provider: "github" | "bydauto";
  config: TransportConfig;
}

const MAX_SMART_HTTP_ATTEMPTS = 3;
const BYDAUTO_DEFAULT_REPO =
  "http://183.238.10.188:9443/ke.jinhong/portal-client-tauri";

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function stageTitle(progress: GitBundleProgress | null): string {
  switch (progress?.stage) {
    case "refs":
      return "正在读取远程 refs";
    case "pack":
      return "正在接收 Git Pack";
    case "verify":
      return "正在校验 Pack 完整性";
    case "bundle":
      return "正在生成 Git Bundle";
    case "complete":
      return "Git Bundle 已完成";
    default:
      return "准备 Clone";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === "AbortError";
}

function isRetryableSmartHttpError(error: unknown): boolean {
  if (isAbortError(error)) return false;
  const message = errorMessage(error);
  if (
    /目标分支 .*不存在|远程仓库没有可识别|Smart HTTP 仅支持|只允许当前 GitHub|Token 格式无效|SHA-1/.test(
      message
    )
  ) {
    return false;
  }
  return /HTTP Error: (403|408|429|5\d\d)|Smart HTTP 返回 HTTP (403|408|429|5\d\d)|Failed to fetch|NetworkError|Trailer|不完整|Content-Type|timeout|timed out|upload-pack 错误/i.test(
    message
  );
}

function withCredentialHint(
  message: string,
  provider: "github" | "bydauto"
): string {
  if (provider === "bydauto") {
    if (/\b401\b/.test(message)) {
      return `${message}。请填写并检查 bydauto-gitpub 用户名和密码/访问令牌`;
    }
    if (/\b403\b/.test(message)) {
      return `${message}。请检查该账号是否有仓库读取权限`;
    }
    if (/\b404\b/.test(message)) {
      return `${message}。请确认仓库路径和账号权限`;
    }
    if (/429|rate limit|限流/i.test(message)) {
      return `${message}。请稍后重试`;
    }
    return message;
  }
  if (/\b401\b/.test(message)) {
    return `${message}。请检查 GitHub Token 是否有效`;
  }
  if (/\b404\b/.test(message)) {
    return `${message}。请确认仓库地址；私有仓库需要填写有访问权限的 GitHub Token`;
  }
  if (
    /403|429|rate limit|secondary rate|abuse|匿名|限流/i.test(message)
  ) {
    return `${message}。可填写 GitHub Token 后重试`;
  }
  return message;
}

function waitForRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("任务已取消。", "AbortError"));
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", handleAbort);
      resolve();
    }, milliseconds);
    const handleAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException("任务已取消。", "AbortError"));
    };
    signal.addEventListener("abort", handleAbort, { once: true });
  });
}

export function GitPanel({ provider, config }: GitPanelProps) {
  const isBydauto = provider === "bydauto";
  const providerLabel = isBydauto ? "bydauto-gitpub" : "GitHub";
  const [repoUrl, setRepoUrl] = useState(
    isBydauto
      ? BYDAUTO_DEFAULT_REPO
      : "https://github.com/isomorphic-git/isomorphic-git"
  );
  const [branch, setBranch] = useState("");
  const [githubToken, setGithubToken] = useState("");
  const [bydautoUsername, setBydautoUsername] = useState("");
  const [bydautoPassword, setBydautoPassword] = useState("");
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState(
    `仅使用 ${providerLabel} Smart HTTP。分支留空时自动识别默认分支，并始终包含全部 Tag。`
  );
  const [statusKind, setStatusKind] = useState<
    "info" | "success" | "warning" | "error"
  >("info");
  const [progress, setProgress] = useState<GitBundleProgress | null>(null);
  const [outcome, setOutcome] = useState<SmartGitBundleResult | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const bundleCleanupTimerRef = useRef<number | null>(null);
  const activeBundleRef = useRef<SmartGitBundleResult | null>(null);

  async function clearPreviousResult(): Promise<void> {
    if (bundleCleanupTimerRef.current !== null) {
      window.clearTimeout(bundleCleanupTimerRef.current);
      bundleCleanupTimerRef.current = null;
    }
    const bundle = activeBundleRef.current;
    activeBundleRef.current = null;
    if (bundle) await cleanupGitBundle(bundle);
    setOutcome(null);
  }

  useEffect(() => {
    void clearGitBundleCache().catch(() => undefined);
    return () => {
      abortRef.current?.abort();
      if (bundleCleanupTimerRef.current !== null) {
        window.clearTimeout(bundleCleanupTimerRef.current);
      }
      if (activeBundleRef.current) {
        void cleanupGitBundle(activeBundleRef.current);
      }
    };
  }, []);

  async function handleClone(event?: React.FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (running) return;
    const url = repoUrl.trim();
    const requestedBranch = branch.trim();
    const token = githubToken.trim() || undefined;
    const username = bydautoUsername.trim();
    const password = bydautoPassword;
    if (!url) {
      setStatus(`请填写 ${providerLabel} 仓库地址。`);
      setStatusKind("error");
      return;
    }
    if (isBydauto && Boolean(username) !== Boolean(password)) {
      setStatus(
        "认证输入不完整：bydauto-gitpub 用户名和密码/访问令牌需要同时填写。"
      );
      setStatusKind("error");
      return;
    }

    abortRef.current?.abort();
    await clearPreviousResult();
    const controller = new AbortController();
    abortRef.current = controller;
    const startedAt = performance.now();
    setRunning(true);
    setProgress(null);
    setElapsedMs(0);
    setStatus("准备 Smart HTTP Clone…");
    setStatusKind("info");
    const timer = window.setInterval(() => {
      setElapsedMs(performance.now() - startedAt);
    }, 100);

    try {
      let result: SmartGitBundleResult | null = null;
      for (let attempt = 1; attempt <= MAX_SMART_HTTP_ATTEMPTS; attempt += 1) {
        try {
          result = await cloneGitBundleSmart({
            url,
            branch: requestedBranch || undefined,
            provider,
            token: isBydauto ? undefined : token,
            username: isBydauto ? username : undefined,
            password: isBydauto ? password : undefined,
            config,
            signal: controller.signal,
            onProgress: (update) => {
              setProgress(update);
              setStatus(update.message);
              setStatusKind(
                update.stage === "complete" ? "success" : "info"
              );
            }
          });
          break;
        } catch (error) {
          if (isAbortError(error)) throw error;
          const message = errorMessage(error);
          const retryable = isRetryableSmartHttpError(error);
          if (!retryable || attempt >= MAX_SMART_HTTP_ATTEMPTS) {
            const attempts =
              attempt > 1 ? `连续 ${attempt} 次尝试后失败` : "失败";
            throw new Error(
              `Smart HTTP ${attempts}：${withCredentialHint(
                message,
                provider
              )}`
            );
          }
          const delayMs = attempt * 1000;
          setStatus(
            `Smart HTTP 第 ${attempt}/${MAX_SMART_HTTP_ATTEMPTS} 次请求失败：${message}。${delayMs / 1000} 秒后重试…`
          );
          setStatusKind("warning");
          await waitForRetry(delayMs, controller.signal);
        }
      }
      if (!result) {
        throw new Error("Smart HTTP 没有返回有效的 Bundle。");
      }
      activeBundleRef.current = result;
      await triggerGitBundleDownload(result);
      setOutcome(result);
      setStatus(
        `已下载 ${result.fileName}：分支 ${result.branch}、${result.tags.length} 个 Tag、${result.objectCount.toLocaleString()} 个对象，Pack SHA-1 校验通过。`
      );
      setStatusKind("success");
      bundleCleanupTimerRef.current = window.setTimeout(() => {
        void cleanupGitBundle(result);
        if (activeBundleRef.current === result) activeBundleRef.current = null;
      }, 30 * 60_000);
    } catch (error) {
      if (isAbortError(error)) {
        setStatus("任务已取消，临时文件已清理。");
        setStatusKind("warning");
        setProgress(null);
      } else {
        setStatus(`Clone 失败：${errorMessage(error)}`);
        setStatusKind("error");
        setProgress(null);
      }
    } finally {
      window.clearInterval(timer);
      setElapsedMs(performance.now() - startedAt);
      abortRef.current = null;
      setRunning(false);
    }
  }

  function handleCancel() {
    abortRef.current?.abort();
  }

  const displayElapsed = Math.max(
    elapsedMs,
    progress?.elapsedMs || 0
  );
  const indeterminate = progress?.indeterminate !== false;
  const percent = Math.max(0, Math.min(100, progress?.percent || 0));
  const receivedBytes = progress?.receivedPackBytes || 0;
  const speed = progress?.bytesPerSecond || 0;
  const requests = progress?.protocolRequests || 0;
  const exampleBundle =
    outcome?.fileName || "repo-main.bundle";

  return (
    <section className="clone-surface" aria-labelledby="clone-heading">
      <div className="clone-heading">
        <div className="clone-mark" aria-hidden="true">
          <Archive size={24} />
        </div>
        <div>
          <span className="eyebrow">
            {isBydauto ? "BYDAUTO-GITPUB SMART HTTP" : "GITHUB SMART HTTP"}
          </span>
          <h1 id="clone-heading">{providerLabel}</h1>
          <p>
            {isBydauto
              ? `浏览器只连接 Cloudflare Worker，由 Worker 固定连接 ${BYDAUTO_UPSTREAM_ORIGIN}`
              : "仅使用 Git Smart HTTP，直接流式生成标准 Bundle"}
          </p>
        </div>
      </div>

      <form className="clone-form" onSubmit={handleClone}>
        <div className="field-group">
          <label htmlFor="clone-repo-url">
            {isBydauto ? "bydauto-gitpub 仓库地址" : "GitHub 仓库地址"}
          </label>
          <input
            id="clone-repo-url"
            type="url"
            value={repoUrl}
            onChange={(event) => setRepoUrl(event.target.value)}
            placeholder={
              isBydauto
                ? "http://183.238.10.188:9443/owner/repo"
                : "https://github.com/owner/repo"
            }
            autoComplete="url"
            spellCheck={false}
            disabled={running}
          />
        </div>
        <div className="field-group clone-branch-field">
          <label htmlFor="clone-branch">
            分支（选填） <span className="optional">可选</span>
          </label>
          <input
            id="clone-branch"
            value={branch}
            onChange={(event) => setBranch(event.target.value)}
            placeholder="留空使用仓库默认分支"
            autoComplete="off"
            spellCheck={false}
            disabled={running}
          />
          <small>自动包含全部 Tag，并保留所选分支的完整提交历史。</small>
        </div>
        {isBydauto ? (
          <div className="clone-credential-fields">
            <div className="field-group">
              <label htmlFor="bydauto-username">bydauto-gitpub 用户名</label>
              <input
                id="bydauto-username"
                type="text"
                value={bydautoUsername}
                onChange={(event) =>
                  setBydautoUsername(event.target.value)
                }
                placeholder="Git HTTPS 用户名"
                autoComplete="off"
                spellCheck={false}
                disabled={running}
              />
            </div>
            <div className="field-group">
              <label htmlFor="bydauto-password">
                密码 / 访问令牌
              </label>
              <input
                id="bydauto-password"
                type="password"
                value={bydautoPassword}
                onChange={(event) =>
                  setBydautoPassword(event.target.value)
                }
                placeholder="密码或访问令牌"
                autoComplete="off"
                spellCheck={false}
                disabled={running}
              />
            </div>
            <small>
              可粘贴浏览器能访问的 FRP 地址；浏览器只连接 NetFetch Worker，Worker 固定连接真实 HTTPS 上游。凭据仅保存在当前页面内存并作为 Basic Auth 转发，不持久化。
            </small>
          </div>
        ) : (
          <div className="field-group clone-token-field">
            <label htmlFor="github-token">
              GitHub Token（可选，用于避免匿名限流）
            </label>
            <input
              id="github-token"
              type="password"
              value={githubToken}
              onChange={(event) => setGithubToken(event.target.value)}
              placeholder="ghp_... 或 github_pat_..."
              autoComplete="off"
              spellCheck={false}
              disabled={running}
            />
            <small>
              仅保存在当前页面内存，经 Cloudflare Worker 转发给 GitHub，不会持久化；Smart HTTP 失败时最多重试 3 次，不会切换到 REST 重建。
            </small>
          </div>
        )}

        <div className="clone-actions">
          <button
            type="submit"
            className="primary-button"
            disabled={running || !repoUrl.trim()}
          >
            <Play size={17} aria-hidden="true" />
            Clone
          </button>
          {running && (
            <button
              type="button"
              className="ghost-button danger"
              onClick={handleCancel}
            >
              <XCircle size={17} aria-hidden="true" />
              取消
            </button>
          )}
        </div>
      </form>

      <div className="docker-local-helper git-local-helper">
        <div className="docker-local-helper-head">
          <div>
            <span className="eyebrow">LOCAL RESTORE</span>
            <h2>本地还原 Git Bundle</h2>
          </div>
          <a
            className="secondary-button local-script-link"
            href="/netfetch-clone-bundle.py"
            download
          >
            <Download size={17} aria-hidden="true" />
            下载转换脚本
          </a>
        </div>
        <pre>
          <code>{`python netfetch-clone-bundle.py .\\${exampleBundle}`}</code>
        </pre>
        <p>
          指定输出目录和分支：
          <code>python netfetch-clone-bundle.py .\repo-develop.bundle .\repo develop</code>
        </p>
      </div>

      {running && (
        <div className="clone-progress-panel" aria-live="polite">
          <div className="clone-progress-head">
            <div>
              <span className="eyebrow">STREAMING BUNDLE</span>
              <h2>{stageTitle(progress)}</h2>
            </div>
            <div className="clone-elapsed">
              <Clock3 size={16} aria-hidden="true" />
              <span>{formatDuration(displayElapsed)}</span>
            </div>
          </div>

          <div
            className={`clone-progress-track ${indeterminate ? "indeterminate" : ""}`}
            role="progressbar"
            aria-label="Clone 进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={
              indeterminate ? undefined : Math.round(percent)
            }
          >
            <div
              className="clone-progress-fill"
              style={
                indeterminate ? undefined : { width: `${percent}%` }
              }
            />
          </div>

          <div className="clone-stat-grid">
            <div>
              <Download size={17} aria-hidden="true" />
              <span>已接收 Pack</span>
              <strong>{formatBytes(receivedBytes)}</strong>
            </div>
            <div>
              <Gauge size={17} aria-hidden="true" />
              <span>下载速度</span>
              <strong>{formatBytes(speed)}/s</strong>
            </div>
            <div>
              <Network size={17} aria-hidden="true" />
              <span>协议请求</span>
              <strong>{requests}</strong>
            </div>
            <div>
              <Archive size={17} aria-hidden="true" />
              <span>协议响应</span>
              <strong>{formatBytes(progress?.responseBytes || 0)}</strong>
            </div>
          </div>

          <div className={`clone-status ${statusKind}`}>
            {statusKind === "error" || statusKind === "warning" ? (
              <AlertTriangle size={17} aria-hidden="true" />
            ) : statusKind === "success" ? (
              <CheckCircle2 size={17} aria-hidden="true" />
            ) : (
              <GitBranch size={17} aria-hidden="true" />
            )}
            <div>
              <span>{status}</span>
              {progress?.sideband && (
                <small>{progress.sideband}</small>
              )}
            </div>
          </div>
        </div>
      )}

      {!running && statusKind !== "info" && (
        <div className={`clone-status clone-result-status ${statusKind}`}>
          {statusKind === "error" || statusKind === "warning" ? (
            <AlertTriangle size={17} aria-hidden="true" />
          ) : (
            <CheckCircle2 size={17} aria-hidden="true" />
          )}
          <span>{status}</span>
        </div>
      )}

      {!running && outcome && (
        <div className="clone-result-meta">
          <span>分支 {outcome.branch}</span>
          <span>{outcome.tags.length} 个 Tag</span>
          <span>{formatBytes(outcome.bundleBytes)}</span>
          <span>{formatDuration(outcome.elapsedMs)}</span>
        </div>
      )}
    </section>
  );
}
