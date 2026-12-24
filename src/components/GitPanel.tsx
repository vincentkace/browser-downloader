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
  clearGitBundleCache,
  cloneGitBundleSmart,
  cleanupGitBundle,
  triggerGitBundleDownload,
  type GitBundleProgress,
  type SmartGitBundleResult
} from "../lib/git-bundle";
import {
  completeGitTask,
  discardGitTask,
  exportRepositoryZip,
  prepareGitTask,
  type GitSyncSession
} from "../lib/git";
import { formatBytes } from "../lib/format";
import type {
  GitCloneResult,
  ProgressUpdate,
  TransportConfig
} from "../lib/types";

interface GitPanelProps {
  config: TransportConfig;
}

type CloneOutcome =
  | { kind: "bundle"; data: SmartGitBundleResult }
  | { kind: "zip"; result: GitCloneResult };

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function stageTitle(progress: GitBundleProgress | null, fallback: boolean): string {
  if (fallback) return "Git 兼容重建";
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

export function GitPanel({ config }: GitPanelProps) {
  const [repoUrl, setRepoUrl] = useState(
    "https://github.com/isomorphic-git/isomorphic-git"
  );
  const [branch, setBranch] = useState("");
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState(
    "输入 GitHub 仓库地址。分支留空时自动使用远程默认分支，并始终包含全部 Tag。"
  );
  const [statusKind, setStatusKind] = useState<
    "info" | "success" | "warning" | "error"
  >("info");
  const [progress, setProgress] = useState<GitBundleProgress | null>(null);
  const [fallbackProgress, setFallbackProgress] = useState<ProgressUpdate | null>(
    null
  );
  const [fallbackMode, setFallbackMode] = useState(false);
  const [outcome, setOutcome] = useState<CloneOutcome | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const bundleCleanupTimerRef = useRef<number | null>(null);
  const activeBundleRef = useRef<SmartGitBundleResult | null>(null);
  const activeSessionRef = useRef<GitSyncSession | null>(null);

  async function clearPreviousResult(): Promise<void> {
    if (bundleCleanupTimerRef.current !== null) {
      window.clearTimeout(bundleCleanupTimerRef.current);
      bundleCleanupTimerRef.current = null;
    }
    const bundle = activeBundleRef.current;
    activeBundleRef.current = null;
    if (bundle) await cleanupGitBundle(bundle);
    const session = activeSessionRef.current;
    activeSessionRef.current = null;
    if (session) await discardGitTask(session);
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
      if (activeSessionRef.current) {
        void discardGitTask(activeSessionRef.current);
      }
    };
  }, []);

  async function runRestFallback(
    url: string,
    requestedBranch: string,
    controller: AbortController
  ): Promise<void> {
    setFallbackMode(true);
    setFallbackProgress({
      percent: 0,
      message: "正在读取 GitHub refs，准备 REST + Raw 兼容重建…"
    });
    setStatus("Smart HTTP 当前受限，正在自动切换 REST + Raw 兼容路径…");
    setStatusKind("warning");

    const onFallbackProgress = (update: ProgressUpdate) => {
      setFallbackProgress(update);
      setStatus(update.message);
      setStatusKind(update.kind || "info");
    };
    try {
      const prepared = await prepareGitTask({
        url,
        branch: requestedBranch || undefined,
        useSwh: false,
        config,
        signal: controller.signal,
        onProgress: onFallbackProgress
      });
      activeSessionRef.current = prepared.session;
      const completed = await completeGitTask(prepared.session, {
        signal: controller.signal,
        onProgress: onFallbackProgress
      });
      await exportRepositoryZip(completed, null, {
        signal: controller.signal,
        onProgress: onFallbackProgress
      });
      setOutcome({ kind: "zip", result: completed });
      setStatus(
        `Smart HTTP 受限，已通过兼容路径生成含完整 .git 的 ZIP：${completed.label}-full-clone.zip`
      );
      setStatusKind("success");
      await discardGitTask(prepared.session);
      activeSessionRef.current = null;
    } catch (error) {
      if (activeSessionRef.current) {
        await discardGitTask(activeSessionRef.current);
        activeSessionRef.current = null;
      }
      throw error;
    }
  }

  async function handleClone(event?: React.FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (running) return;
    const url = repoUrl.trim();
    const requestedBranch = branch.trim();
    if (!url) {
      setStatus("请填写 GitHub 仓库地址。");
      setStatusKind("error");
      return;
    }

    abortRef.current?.abort();
    await clearPreviousResult();
    const controller = new AbortController();
    abortRef.current = controller;
    const startedAt = performance.now();
    setRunning(true);
    setFallbackMode(false);
    setProgress(null);
    setFallbackProgress(null);
    setElapsedMs(0);
    setStatus("准备 Smart HTTP Clone…");
    setStatusKind("info");
    const timer = window.setInterval(() => {
      setElapsedMs(performance.now() - startedAt);
    }, 100);

    try {
      const result = await cloneGitBundleSmart({
        url,
        branch: requestedBranch || undefined,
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
      activeBundleRef.current = result;
      await triggerGitBundleDownload(result);
      setOutcome({ kind: "bundle", data: result });
      setStatus(
        `已下载 ${result.fileName}：分支 ${result.branch}、${result.tags.length} 个 Tag、${result.objectCount.toLocaleString()} 个对象，Pack SHA-1 校验通过。`
      );
      setStatusKind("success");
      bundleCleanupTimerRef.current = window.setTimeout(() => {
        void cleanupGitBundle(result);
        if (activeBundleRef.current === result) activeBundleRef.current = null;
      }, 30 * 60_000);
    } catch (error) {
      if ((error as { name?: string })?.name === "AbortError") {
        setStatus("任务已取消，临时文件已清理。");
        setStatusKind("warning");
        setProgress(null);
      } else {
        const message = error instanceof Error ? error.message : String(error);
        try {
          setStatus(`Smart HTTP 失败：${message}。正在自动回退…`);
          await runRestFallback(url, requestedBranch, controller);
        } catch (fallbackError) {
          if ((fallbackError as { name?: string })?.name === "AbortError") {
            setStatus("任务已取消，临时文件已清理。");
            setStatusKind("warning");
          } else {
            setStatus(
              `Clone 失败：${
                fallbackError instanceof Error
                  ? fallbackError.message
                  : String(fallbackError)
              }`
            );
            setStatusKind("error");
          }
        }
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
  const indeterminate = fallbackMode
    ? false
    : progress?.indeterminate !== false;
  const percent = fallbackMode
    ? Math.max(0, Math.min(100, fallbackProgress?.percent || 0))
    : Math.max(0, Math.min(100, progress?.percent || 0));
  const receivedBytes = progress?.receivedPackBytes || 0;
  const speed = progress?.bytesPerSecond || 0;
  const requests = progress?.protocolRequests || 0;
  const exampleBundle =
    outcome?.kind === "bundle" ? outcome.data.fileName : "repo-main.bundle";

  return (
    <section className="clone-surface" aria-labelledby="clone-heading">
      <div className="clone-heading">
        <div className="clone-mark" aria-hidden="true">
          <Archive size={24} />
        </div>
        <div>
          <span className="eyebrow">GIT REPOSITORY DOWNLOADER</span>
          <h1 id="clone-heading">NetFetch</h1>
          <p>Git 仓库下载工具</p>
        </div>
      </div>

      <form className="clone-form" onSubmit={handleClone}>
        <div className="field-group">
          <label htmlFor="clone-repo-url">Git 仓库地址</label>
          <input
            id="clone-repo-url"
            type="url"
            value={repoUrl}
            onChange={(event) => setRepoUrl(event.target.value)}
            placeholder="https://github.com/owner/repo"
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
              <span className="eyebrow">
                {fallbackMode ? "COMPATIBILITY FALLBACK" : "STREAMING BUNDLE"}
              </span>
              <h2>{stageTitle(progress, fallbackMode)}</h2>
            </div>
            <div className="clone-elapsed">
              <Clock3 size={16} aria-hidden="true" />
              <span>{formatDuration(displayElapsed)}</span>
            </div>
          </div>

          <div
            className={`clone-progress-track ${
              indeterminate && !fallbackMode ? "indeterminate" : ""
            }`}
            role="progressbar"
            aria-label="Clone 进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={
              indeterminate && !fallbackMode ? undefined : Math.round(percent)
            }
          >
            <div
              className="clone-progress-fill"
              style={
                indeterminate && !fallbackMode
                  ? undefined
                  : { width: `${percent}%` }
              }
            />
          </div>

          {!fallbackMode && (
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
          )}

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
              {progress?.sideband && !fallbackMode && (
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

      {!running && outcome?.kind === "bundle" && (
        <div className="clone-result-meta">
          <span>分支 {outcome.data.branch}</span>
          <span>{outcome.data.tags.length} 个 Tag</span>
          <span>{formatBytes(outcome.data.bundleBytes)}</span>
          <span>{formatDuration(outcome.data.elapsedMs)}</span>
        </div>
      )}
    </section>
  );
}
