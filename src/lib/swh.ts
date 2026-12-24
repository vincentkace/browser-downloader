import { backendJson, directFetch } from "./transport";
import type { ProgressUpdate, TransportConfig } from "./types";

const SWH_BASE = "https://archive.softwareheritage.org";

async function directJson<T>(
  config: TransportConfig,
  url: string,
  init: RequestInit,
  label: string
): Promise<T> {
  const response = await directFetch(config, url, init, label);
  const text = await response.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`Software Heritage 返回了无法识别的响应（HTTP ${response.status}）。`);
  }
  if (!response.ok) {
    throw new Error(body?.error || `Software Heritage 返回 HTTP ${response.status}。`);
  }
  return body as T;
}

export async function findLatestSwhSnapshot(
  owner: string,
  repo: string,
  config: TransportConfig
): Promise<{ swhid: string; origin: string } | null> {
  const origin = `https://github.com/${owner}/${repo}`;
  const query = `query {
    origin(url: "${origin}") {
      url
      latestSnapshot {
        swhid
      }
    }
  }`;
  let response: {
    data?: {
      origin?: {
        url: string;
        latestSnapshot?: { swhid?: string } | null;
      } | null;
    };
    errors?: Array<{ message?: string }>;
  } | null = null;
  try {
    response = await directJson(
      config,
      `${SWH_BASE}/graphql/`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query })
      },
      "Software Heritage GraphQL"
    );
  } catch (error) {
    if ((error as { name?: string })?.name === "AbortError") throw error;
    const fallback = await backendJson<{
      ok: true;
      available: boolean;
      snapshot: string | null;
    }>(
      config,
      "api/git/swh-archive",
      {
        method: "POST",
        body: JSON.stringify({ owner, repo })
      },
      "Software Heritage snapshot"
    );
    if (!fallback.available || !fallback.snapshot) return null;
    response = {
      data: {
        origin: {
          url: origin,
          latestSnapshot: { swhid: fallback.snapshot }
        }
      }
    };
  }
  if (!response || response.errors?.length) return null;
  const originData = response.data?.origin;
  const swhid = originData?.latestSnapshot?.swhid;
  if (!originData || !swhid) return null;
  return { swhid, origin: originData.url };
}

interface VaultResponse {
  fetch_url: string;
  progress_message: string | null;
  id: number;
  status: "new" | "cooking" | "done" | "failed";
  swhid: string;
}

interface BackendVaultResponse {
  ok: true;
  available: boolean;
  snapshot: string | null;
  vault: VaultResponse | null;
}

export async function prepareVaultArchive(
  swhid: string,
  config: TransportConfig,
  options: {
    signal?: AbortSignal;
    onProgress?: (update: ProgressUpdate) => void;
  } = {}
): Promise<{ fetchUrl: string; swhid: string; suggestedName: string }> {
  const endpoint = `${SWH_BASE}/api/1/vault/git-bare/${swhid}/`;
  const directRequest = () =>
    directJson<VaultResponse>(
      config,
      endpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: options.signal
      },
      "Software Heritage Vault"
    );
  const directStatus = () =>
    directJson<VaultResponse>(
      config,
      endpoint,
      { signal: options.signal },
      "Software Heritage Vault poll"
    );
  const backendStatus = () =>
    backendJson<BackendVaultResponse>(
      config,
      "api/git/swh-archive",
      {
        method: "POST",
        body: JSON.stringify({ swhid }),
        signal: options.signal
      },
      "Software Heritage Vault"
    );

  let result: VaultResponse;
  let useBackend = false;
  try {
    result = await directRequest();
  } catch (error) {
    if ((error as { name?: string })?.name === "AbortError") throw error;
    useBackend = true;
    const fallback = await backendStatus();
    if (!fallback.vault) throw new Error("Software Heritage 没有返回 Vault 状态。");
    result = fallback.vault;
  }

  const deadline = Date.now() + 30 * 60_000;
  let attempt = 0;
  while (result.status !== "done") {
    if (options.signal?.aborted) {
      throw new DOMException("任务已取消。", "AbortError");
    }
    if (result.status === "failed") {
      throw new Error("Software Heritage Vault 归档任务失败。");
    }
    if (Date.now() >= deadline) {
      throw new Error("等待 Software Heritage Vault 归档超时。");
    }
    attempt += 1;
    options.onProgress?.({
      percent: Math.min(18, 6 + attempt),
      message:
        result.progress_message ||
        `Software Heritage 正在准备归档（状态：${result.status}）…`
    });
    await new Promise((resolve) => window.setTimeout(resolve, 3000));
    if (useBackend) {
      const fallback = await backendStatus();
      if (!fallback.vault) throw new Error("Software Heritage 没有返回 Vault 状态。");
      result = fallback.vault;
    } else {
      result = await directStatus();
    }
  }
  return {
    fetchUrl: result.fetch_url,
    swhid: result.swhid,
    suggestedName: result.swhid.replaceAll(":", "_") + ".git.tar"
  };
}

export function triggerSwhArchiveDownload(url: string, suggestedName: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = suggestedName;
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

export function triggerCodeloadDownload(url: string, suggestedName: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = suggestedName;
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}
