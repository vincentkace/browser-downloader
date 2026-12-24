import { backendEndpoint } from "./transport";
import type { DiagnosticResult, TransportConfig } from "./types";

interface Probe {
  id: string;
  label: string;
  target: string;
  hint: string;
  run: (signal: AbortSignal) => Promise<{ status: number; detail?: string }>;
}

function jsonResponse(response: Response): Promise<any> {
  return response.json();
}

function makeProbes(config: TransportConfig): Probe[] {
  return [
    {
      id: "backend-health",
      label: "轻量后端健康检查",
      target: backendEndpoint(config, "api/health"),
      hint: "确认网页托管与专用元数据 API 可用。",
      run: async (signal) => {
        const response = await fetch(backendEndpoint(config, "api/health"), {
          signal,
          cache: "no-store"
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await jsonResponse(response);
        return { status: response.status, detail: `${body.name} v${body.version}` };
      }
    },
    {
      id: "github-rest",
      label: "GitHub REST API",
      target: "https://api.github.com/zen",
      hint: "浏览器直接读取 GitHub refs、commit、tree 和 blob 元数据。",
      run: async (signal) => {
        const response = await fetch("https://api.github.com/zen", {
          signal,
          cache: "no-store",
          headers: {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28"
          }
        });
        const text = await response.text();
        if (!response.ok) throw new Error(`HTTP ${response.status} ${text.slice(0, 100)}`);
        return { status: response.status, detail: text.slice(0, 80) };
      }
    },
    {
      id: "github-raw",
      label: "GitHub Raw CDN",
      target:
        "https://raw.githubusercontent.com/octocat/Hello-World/master/README",
      hint: "历史 Blob 可由浏览器直接读取并经本地 Git SHA 校验。",
      run: async (signal) => {
        const response = await fetch(
          "https://raw.githubusercontent.com/octocat/Hello-World/master/README",
          { signal, cache: "no-store" }
        );
        const text = await response.text();
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return { status: response.status, detail: `响应：${text.slice(0, 60)}` };
      }
    },
    {
      id: "swh-archive",
      label: "Software Heritage 元数据",
      target: backendEndpoint(config, "api/git/swh-archive"),
      hint: "后端解析 Snapshot 与 Vault 状态，归档文件仍由浏览器原生下载。",
      run: async (signal) => {
        const response = await fetch(backendEndpoint(config, "api/git/swh-archive"), {
          method: "POST",
          signal,
          cache: "no-store",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ owner: "octocat", repo: "Hello-World" })
        });
        const body = await jsonResponse(response);
        if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
        return {
          status: response.status,
          detail: body.available
            ? `Snapshot ${String(body.snapshot).slice(0, 24)}… · Vault ${body.vault?.status}`
            : "该仓库尚未归档"
        };
      }
    },
    {
      id: "backend-docker",
      label: "Docker 元数据解析",
      target: backendEndpoint(config, "api/docker/check"),
      hint: "后端只检查 Registry 认证并返回临时下载地址，不读取 Layer。",
      run: async (signal) => {
        const response = await fetch(backendEndpoint(config, "api/docker/check"), {
          method: "POST",
          signal,
          cache: "no-store",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ image: "hello-world:latest" })
        });
        const body = await jsonResponse(response);
        if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
        return {
          status: response.status,
          detail: `${body.registryHost} · ${body.authScheme}`
        };
      }
    }
  ];
}

async function runProbe(
  probe: Probe,
  signal: AbortSignal
): Promise<DiagnosticResult> {
  const started = performance.now();
  try {
    const result = await probe.run(signal);
    return {
      id: probe.id,
      label: probe.label,
      target: probe.target,
      ok: true,
      status: result.status,
      detail: result.detail || `HTTP ${result.status}`,
      durationMs: Math.round(performance.now() - started),
      hint: probe.hint
    };
  } catch (error) {
    return {
      id: probe.id,
      label: probe.label,
      target: probe.target,
      ok: false,
      detail:
        error instanceof DOMException && error.name === "AbortError"
          ? "请求超时"
          : error instanceof Error
            ? error.message
            : String(error),
      durationMs: Math.round(performance.now() - started),
      hint: probe.hint
    };
  }
}

export async function runNetworkDiagnostics(
  config: TransportConfig
): Promise<DiagnosticResult[]> {
  return Promise.all(
    makeProbes(config).map(async (probe) => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 12_000);
    try {
      return await runProbe(probe, controller.signal);
    } finally {
      window.clearTimeout(timer);
    }
    })
  );
}
