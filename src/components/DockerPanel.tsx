import {
  AlertTriangle,
  CheckCircle2,
  Container,
  Download,
  FileCheck2,
  Layers3,
  Play,
  Save,
  XCircle
} from "lucide-react";
import { useRef, useState } from "react";
import {
  prepareNativeDockerPull,
  triggerNativeLayerDownloads
} from "../lib/docker";
import { formatBytes, shortenMiddle } from "../lib/format";
import type {
  NativeDockerPlan,
  ProgressUpdate,
  TransportConfig
} from "../lib/types";

interface DockerPanelProps {
  config: TransportConfig;
}

const PLATFORMS = [
  { value: "linux/amd64", label: "Linux · amd64" },
  { value: "linux/arm64", label: "Linux · arm64" },
  { value: "linux/arm/v7", label: "Linux · arm/v7" },
  { value: "linux/386", label: "Linux · 386" }
];

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(offset, offset + chunkSize)
    );
  }
  return btoa(binary);
}

function downloadBlob(fileName: string, body: BlobPart, type: string): void {
  const blob = new Blob([body], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function DockerPanel({ config }: DockerPanelProps) {
  const [image, setImage] = useState("hello-world:latest");
  const [platform, setPlatform] = useState("linux/amd64");
  const [plan, setPlan] = useState<NativeDockerPlan | null>(null);
  const [resolving, setResolving] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [status, setStatus] = useState(
    "输入镜像名称并解析元数据；Layer 可由本地脚本直接下载和组装。"
  );
  const [statusKind, setStatusKind] = useState<
    "info" | "success" | "warning" | "error"
  >("info");
  const abortRef = useRef<AbortController | null>(null);

  async function handleResolve(event?: React.FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (resolving) return;
    const imageName = image.trim();
    if (!imageName) {
      setStatus("请填写 Docker 镜像名称。");
      setStatusKind("error");
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setResolving(true);
    setPlan(null);
    setProgress({ percent: 0, message: "正在解析镜像元数据…" });
    setStatus("后端正在读取 Token、Manifest、配置和 Layer 临时地址…");
    setStatusKind("info");
    try {
      const nextPlan = await prepareNativeDockerPull({
        image: imageName,
        platform,
        taskId: crypto.randomUUID(),
        config,
        signal: controller.signal,
        onProgress: (update) => {
          setProgress(update);
          setStatus(update.message);
          setStatusKind(update.kind || "info");
        }
      });
      setPlan(nextPlan);
      setProgress({ percent: 100, message: "镜像计划已生成。" });
      setStatus(
        `已解析 ${nextPlan.layers.length} 个 Layer，总压缩大小 ${formatBytes(nextPlan.totalCompressedBytes)}。`
      );
      setStatusKind("success");
    } catch (error) {
      if ((error as { name?: string })?.name === "AbortError") {
        setStatus("已取消解析。");
        setStatusKind("warning");
      } else {
        setStatus(
          `解析失败：${error instanceof Error ? error.message : String(error)}`
        );
        setStatusKind("error");
      }
      setProgress(null);
    } finally {
      abortRef.current = null;
      setResolving(false);
    }
  }

  function handleCancel() {
    abortRef.current?.abort();
  }

  function handleDownloadPlan() {
    if (!plan) return;
    const payload = {
      version: 1,
      taskId: plan.taskId,
      image: plan.image,
      registryHost: plan.registryHost,
      repository: plan.repository,
      reference: plan.reference,
      displayName: plan.displayName,
      platform: plan.platform,
      fileName: plan.fileName,
      configDigest: plan.configDigest,
      configBytesBase64: bytesToBase64(plan.configBytes),
      layers: plan.layers,
      archiveManifest: plan.archiveManifest,
      repositories: plan.repositories,
      totalCompressedBytes: plan.totalCompressedBytes
    };
    downloadBlob(
      `netfetch-docker-${plan.taskId}.json`,
      JSON.stringify(payload, null, 2),
      "application/json"
    );
    setStatus("已下载计划 JSON。请同时下载通用组装脚本。");
    setStatusKind("info");
  }

  function handleDownloadScript() {
    const anchor = document.createElement("a");
    anchor.href = "/assemble-docker.py";
    anchor.download = "assemble-docker.py";
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setStatus("已下载通用组装脚本 assemble-docker.py。");
    setStatusKind("info");
  }

  function handleDownloadAllLayers() {
    if (!plan) return;
    triggerNativeLayerDownloads(plan);
    setStatus(
      `已触发 ${plan.layers.length} 个 Layer 原生下载。若浏览器拦截多文件下载，推荐直接运行本地脚本自动下载。`
    );
    setStatusKind("warning");
  }

  function handleDownloadLayer(index: number) {
    if (!plan) return;
    triggerNativeLayerDownloads(plan, index);
    setStatus(`已触发 Layer ${index + 1} 原生下载。`);
    setStatusKind("info");
  }

  const planFileName = plan ? `netfetch-docker-${plan.taskId}.json` : "netfetch-docker-<taskId>.json";
  const outputFileName = plan?.fileName || "image.tar";

  return (
    <section className="clone-surface docker-surface" aria-labelledby="docker-heading">
      <div className="clone-heading">
        <div className="clone-mark" aria-hidden="true">
          <Container size={24} />
        </div>
        <div>
          <span className="eyebrow">DOCKER IMAGE DOWNLOADER</span>
          <h1 id="docker-heading">Docker Pull</h1>
          <p>解析镜像元数据，Layer 由本地脚本直连 CDN 下载并组装 TAR</p>
        </div>
      </div>

      <form className="clone-form" onSubmit={handleResolve}>
        <div className="field-group">
          <label htmlFor="docker-image">镜像名称</label>
          <input
            id="docker-image"
            value={image}
            onChange={(event) => setImage(event.target.value)}
            placeholder="hello-world:latest"
            autoComplete="off"
            spellCheck={false}
            disabled={resolving}
          />
        </div>
        <div className="field-group">
          <label htmlFor="docker-platform">目标平台</label>
          <select
            id="docker-platform"
            value={platform}
            onChange={(event) => setPlatform(event.target.value)}
            disabled={resolving}
          >
            {PLATFORMS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </div>
        <div className="clone-actions">
          <button
            type="submit"
            className="primary-button"
            disabled={resolving || !image.trim()}
          >
            <Play size={17} aria-hidden="true" />
            解析镜像
          </button>
          {resolving && (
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

      {resolving && progress && (
        <div className="clone-progress-panel" aria-live="polite">
          <div className="clone-progress-head">
            <div>
              <span className="eyebrow">REGISTRY METADATA</span>
              <h2>正在解析镜像计划</h2>
            </div>
          </div>
          <div
            className="clone-progress-track"
            role="progressbar"
            aria-label="Docker 元数据解析进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress.percent)}
          >
            <div
              className="clone-progress-fill"
              style={{ width: `${progress.percent}%` }}
            />
          </div>
          <div className={`clone-status ${statusKind}`}>
            <Layers3 size={17} aria-hidden="true" />
            <span>{status}</span>
          </div>
        </div>
      )}

      {!resolving && plan && (
        <div className="docker-plan-panel">
          <div className="docker-plan-summary">
            <div>
              <span>镜像</span>
              <strong>{plan.displayName}</strong>
              <small>{shortenMiddle(plan.repository, 56)}</small>
            </div>
            <div>
              <span>平台</span>
              <strong>{plan.platform}</strong>
              <small>{plan.registryHost}</small>
            </div>
            <div>
              <span>Layer</span>
              <strong>{plan.layers.length}</strong>
              <small>{formatBytes(plan.totalCompressedBytes)}</small>
            </div>
          </div>

          <div className="clone-actions docker-plan-actions">
            <button
              type="button"
              className="primary-button"
              onClick={handleDownloadPlan}
            >
              <Save size={17} aria-hidden="true" />
              下载计划 JSON
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={handleDownloadScript}
            >
              <FileCheck2 size={17} aria-hidden="true" />
              下载组装脚本
            </button>
            <button
              type="button"
              className="secondary-button"
              onClick={handleDownloadAllLayers}
            >
              <Download size={17} aria-hidden="true" />
              下载全部 Layer
            </button>
          </div>

          <div className="docker-local-helper">
            <div className="docker-local-helper-head">
              <div>
                <span className="eyebrow">LOCAL ASSEMBLY</span>
                <h2>本地组装 Docker TAR</h2>
              </div>
              <span>推荐：脚本直接下载 Layer</span>
            </div>
            <pre>
              <code>{`python assemble-docker.py --plan .\\${planFileName}\ndocker load -i .\\${outputFileName}`}</code>
            </pre>
            <p>
              如果已经用浏览器下载了 Layer，可追加：
              <code> --layers-dir .\\Downloads</code>。脚本会按 SHA-256 自动匹配，不依赖文件名。
            </p>
          </div>

          <div className="docker-layer-list">
            {plan.layers.map((layer) => (
              <div className="docker-layer-row" key={layer.index}>
                <div>
                  <strong>Layer {layer.index + 1}</strong>
                  <span>{shortenMiddle(layer.digest, 34)}</span>
                </div>
                <div>
                  <span>{formatBytes(layer.size)}</span>
                  <button
                    type="button"
                    className="icon-button"
                    onClick={() => handleDownloadLayer(layer.index)}
                    aria-label={`下载 Layer ${layer.index + 1}`}
                    title={`下载 Layer ${layer.index + 1}`}
                  >
                    <Download size={17} aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {!resolving && statusKind !== "info" && (
        <div className={`clone-status clone-result-status ${statusKind}`}>
          {statusKind === "error" || statusKind === "warning" ? (
            <AlertTriangle size={17} aria-hidden="true" />
          ) : (
            <CheckCircle2 size={17} aria-hidden="true" />
          )}
          <span>{status}</span>
        </div>
      )}
    </section>
  );
}
