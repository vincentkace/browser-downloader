import {
  CheckCircle2,
  CircleX,
  Clock3,
  Globe2,
  LoaderCircle,
  Play,
  Server
} from "lucide-react";
import { useState } from "react";
import { runNetworkDiagnostics } from "../lib/diagnostic";
import { shortenMiddle } from "../lib/format";
import type { DiagnosticResult, TransportConfig } from "../lib/types";

interface DiagnosticsPanelProps {
  config: TransportConfig;
}

export function DiagnosticsPanel({ config }: DiagnosticsPanelProps) {
  const [results, setResults] = useState<DiagnosticResult[]>([]);
  const [running, setRunning] = useState(false);

  async function handleRun() {
    if (running) return;
    setRunning(true);
    setResults([]);
    try {
      const next = await runNetworkDiagnostics(config);
      setResults(next);
    } finally {
      setRunning(false);
    }
  }

  const passed = results.filter((item) => item.ok).length;
  return (
    <section className="diagnostics-surface" aria-labelledby="diagnostics-heading">
      <div className="surface-heading">
        <div>
          <span className="eyebrow">CORS & ROUTING</span>
          <h1 id="diagnostics-heading">连接诊断</h1>
          <p>检测真实浏览器能否读取目标服务的响应正文，而不只判断网络是否连通。</p>
        </div>
        <button
          type="button"
          className="primary-button"
          onClick={handleRun}
          disabled={running}
        >
          {running ? (
            <LoaderCircle size={17} className="spin" aria-hidden="true" />
          ) : (
            <Play size={17} aria-hidden="true" />
          )}
          {running ? "正在检测" : "运行全部检测"}
        </button>
      </div>

      <div className="diagnostic-summary">
        <div>
          <Server size={18} aria-hidden="true" />
          <span>数据边界</span>
          <strong>仅元数据后端</strong>
        </div>
        <div>
          <CheckCircle2 size={18} aria-hidden="true" />
          <span>可读取接口</span>
          <strong>{results.length ? `${passed} / ${results.length}` : "尚未检测"}</strong>
        </div>
        <div>
          <Clock3 size={18} aria-hidden="true" />
          <span>累计耗时</span>
          <strong>
            {results.length
              ? `${results.reduce((sum, item) => sum + item.durationMs, 0)} ms`
              : "—"}
          </strong>
        </div>
      </div>

      <div className="probe-list" aria-live="polite">
        {results.length === 0 ? (
          <div className="diagnostic-empty">
            <Globe2 size={26} aria-hidden="true" />
            <div>
              <strong>尚未运行检测</strong>
              <span>
                检测轻量后端、GitHub 直连数据源与 Software Heritage 是否可用。
              </span>
            </div>
          </div>
        ) : (
          results.map((item) => (
            <article className="probe-row" key={item.id}>
              <div className={`probe-icon ${item.ok ? "good" : "bad"}`}>
                {item.ok ? (
                  <CheckCircle2 size={20} aria-hidden="true" />
                ) : (
                  <CircleX size={20} aria-hidden="true" />
                )}
              </div>
              <div className="probe-main">
                <div className="probe-title">
                  <strong>{item.label}</strong>
                  <span className={`probe-status ${item.ok ? "good" : "bad"}`}>
                    {item.ok ? `HTTP ${item.status ?? "OK"}` : "不可读取"}
                  </span>
                </div>
                <code>{shortenMiddle(item.target, 84)}</code>
                <p>{item.detail}</p>
                <span className="probe-hint">{item.hint}</span>
              </div>
              <time>{item.durationMs} ms</time>
            </article>
          ))
        )}
      </div>

      <div className="diagnostic-footnote">
        <strong>如何理解结果</strong>
        <p>
          “不可读取”通常是浏览器 CORS 拦截，不代表目标网站无法访问。普通网页只有在响应携带允许当前
          Origin 的 `Access-Control-Allow-Origin` 时才能读取正文；扩展权限、WASM 和 Service Worker
          都不能绕过这一限制。
        </p>
      </div>
    </section>
  );
}
