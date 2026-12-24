import {
  CircleAlert,
  CircleCheck,
  Info,
  LoaderCircle,
  TerminalSquare,
  TriangleAlert
} from "lucide-react";
import { useEffect, useRef } from "react";
import { formatBytes, formatClock } from "../lib/format";
import type { ProgressUpdate } from "../lib/types";

export interface LogItem {
  id: number;
  time: string;
  level: "info" | "success" | "warning" | "error";
  message: string;
}

interface ActivityConsoleProps {
  title?: string;
  status: string;
  statusKind?: "info" | "success" | "warning" | "error";
  progress: number;
  busy: boolean;
  logs: LogItem[];
  traffic: {
    direct: number;
    gateway: number;
    native?: number;
    nativeEstimated?: boolean;
  };
}

export function makeLog(level: LogItem["level"], message: string): LogItem {
  return {
    id: Date.now() + Math.random(),
    time: formatClock(),
    level,
    message
  };
}

export function progressLog(update: ProgressUpdate): LogItem {
  return makeLog(update.kind || "info", update.message);
}

export function ActivityConsole({
  title = "传输记录",
  status,
  statusKind = "info",
  progress,
  busy,
  logs,
  traffic
}: ActivityConsoleProps) {
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [logs.length]);

  const StatusIcon =
    statusKind === "success"
      ? CircleCheck
      : statusKind === "error"
        ? CircleAlert
        : statusKind === "warning"
          ? TriangleAlert
          : busy
            ? LoaderCircle
            : Info;
  const native = traffic.native || 0;
  const total = traffic.direct + traffic.gateway + native;

  return (
    <aside className="activity-panel" aria-label={title}>
      <div className="activity-head">
        <div>
          <span className="eyebrow">ACTIVITY</span>
          <h2>{title}</h2>
        </div>
        <TerminalSquare size={20} aria-hidden="true" />
      </div>

      <div className={`status-line status-${statusKind}`} role="status" aria-live="polite">
        <StatusIcon
          size={18}
          className={busy ? "spin" : undefined}
          aria-hidden="true"
        />
        <span>{status}</span>
      </div>

      <div className="progress-track" aria-label={`进度 ${progress}%`}>
        <div className="progress-fill" style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
      </div>
      <div className="progress-meta">
        <span>{busy ? "正在处理" : progress >= 100 ? "已完成" : "等待任务"}</span>
        <strong>{Math.round(progress)}%</strong>
      </div>

      <div className="traffic-meter">
        <div className="traffic-numbers">
          <div>
            <span>前端直连</span>
            <strong>{formatBytes(traffic.direct)}</strong>
          </div>
          <div className="native">
            <span>{traffic.nativeEstimated ? "原生下载（估算）" : "原生下载"}</span>
            <strong>{formatBytes(native)}</strong>
          </div>
          <div>
            <span>后端转发</span>
            <strong>{formatBytes(traffic.gateway)}</strong>
          </div>
        </div>
        <div className="traffic-bar" aria-hidden="true">
          <span
            className="traffic-direct"
            style={{
              width: `${total > 0 ? traffic.direct / total * 100 : 0}%`
            }}
          />
          <span
            className="traffic-native"
            style={{
              width: `${total > 0 ? native / total * 100 : 0}%`
            }}
          />
          <span
            className="traffic-gateway"
            style={{
              width: `${total > 0 ? traffic.gateway / total * 100 : 0}%`
            }}
          />
        </div>
        <p>
          {total > 0
            ? `后端占已统计流量 ${Math.round(traffic.gateway / total * 100)}%`
            : "等待网络响应"}
          <span>含响应体与原生下载清单；不含请求头和 TLS</span>
        </p>
      </div>

      <div className="console" role="log" aria-live="polite">
        {logs.length === 0 ? (
          <div className="console-empty">任务开始后，传输路径与阶段状态会显示在这里。</div>
        ) : (
          logs.map((item) => (
            <div className={`log-row log-${item.level}`} key={item.id}>
              <time>{item.time}</time>
              <span>{item.message}</span>
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>
    </aside>
  );
}
