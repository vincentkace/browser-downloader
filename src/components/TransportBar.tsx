import {
  CheckCircle2,
  CircleAlert,
  RefreshCw,
  Server
} from "lucide-react";

interface TransportBarProps {
  backendUrl: string;
  onBackendUrlChange: (value: string) => void;
  health: {
    ok: boolean;
    detail: string;
    durationMs: number;
    version?: string;
  } | null;
  checking: boolean;
  onRefreshHealth: () => void;
}

export function TransportBar({
  backendUrl,
  onBackendUrlChange,
  health,
  checking,
  onRefreshHealth
}: TransportBarProps) {
  return (
    <section className="transport-bar" aria-label="后端连接">
      <div className="transport-main">
        <div className="field-group transport-mode-group">
          <span className="field-label">数据边界</span>
          <div className="mode-badge">
            <Server size={17} aria-hidden="true" />
            <span>
              <strong>仅元数据后端</strong>
              <small>无通用代理 · 不转发大文件</small>
            </span>
          </div>
        </div>

        <div className="field-group gateway-field">
          <label className="field-label" htmlFor="backend-url">
            后端地址
          </label>
          <input
            id="backend-url"
            type="url"
            value={backendUrl}
            onChange={(event) => onBackendUrlChange(event.target.value)}
            placeholder="https://download.example.com"
            spellCheck={false}
          />
        </div>

        <div className="health-block">
          <span className="field-label">后端状态</span>
          <div className={`health-pill ${health?.ok ? "good" : "bad"}`}>
            {checking ? (
              <RefreshCw size={16} className="spin" aria-hidden="true" />
            ) : health?.ok ? (
              <CheckCircle2 size={16} aria-hidden="true" />
            ) : (
              <CircleAlert size={16} aria-hidden="true" />
            )}
            <span>
              {checking
                ? "检测中"
                : health?.ok
                  ? `在线${health.version ? ` · v${health.version}` : ""}`
                  : "不可用"}
            </span>
          </div>
        </div>

        <button
          type="button"
          className="icon-button"
          onClick={onRefreshHealth}
          disabled={checking}
          aria-label="重新检测后端"
          title="重新检测后端"
        >
          <RefreshCw size={18} className={checking ? "spin" : undefined} />
        </button>
      </div>
      <p className="transport-hint">
        后端只解析 Docker Token、Manifest、CDN 地址和 GitHub commit 时区元数据；仓库与镜像正文全部由浏览器直连外部数据源。
      </p>
      {health && !health.ok && (
        <p className="transport-warning">{health.detail}</p>
      )}
    </section>
  );
}
