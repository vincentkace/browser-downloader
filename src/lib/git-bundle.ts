import git, {
  type GitHttpRequest,
  type GitHttpResponse,
  type HttpClient,
  type ServerRef
} from "isomorphic-git";
import { createSHA1 } from "hash-wasm";
import {
  getNetfetchOpfsRoot,
  OpfsFs,
  type OpfsPromises
} from "./opfs-fs";
import { parseGitUrl } from "./git-url";
import { backendEndpoint } from "./transport";
import type { TransportConfig } from "./types";

export interface GitBundleProgress {
  stage: "refs" | "pack" | "verify" | "bundle" | "complete";
  message: string;
  indeterminate: boolean;
  percent: number;
  receivedPackBytes: number;
  responseBytes: number;
  bytesPerSecond: number;
  elapsedMs: number;
  protocolRequests: number;
  sideband: string | null;
}

export interface SmartGitBundleOptions {
  url: string;
  branch?: string;
  provider?: "github" | "bydauto";
  token?: string;
  username?: string;
  password?: string;
  config: TransportConfig;
  signal?: AbortSignal;
  onProgress?: (progress: GitBundleProgress) => void;
}

export interface SmartGitBundleResult {
  taskRoot: string;
  filePath: string;
  fileName: string;
  bundleBytes: number;
  packBytes: number;
  packSha: string;
  objectCount: number;
  branch: string;
  defaultBranch: string;
  headOid: string;
  tags: string[];
  protocolRequests: number;
  responseBytes: number;
  elapsedMs: number;
}

interface SmartHttpStats {
  requests: number;
  responseBytes: number;
}

interface PackHeaderInfo {
  version: number;
  objectCount: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const BYDAUTO_UPSTREAM_ORIGIN = "https://gcyim.byd.com:9443";
const BYDAUTO_INPUT_HOSTS = new Set([
  "gcyim.byd.com:9443",
  "183.238.10.188:9443"
]);

function base64Utf8(value: string): string {
  const bytes = encoder.encode(value);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(offset, offset + chunkSize)
    );
  }
  return btoa(binary);
}

export function buildGitBasicAuthorization(
  username: string,
  password: string
): string {
  const user = username.trim();
  if (!user) throw new Error("Git 用户名不能为空。");
  if (user.includes(":")) throw new Error("Git 用户名不能包含冒号。");
  if (!password) throw new Error("Git 密码或访问令牌不能为空。");
  const raw = `${user}:${password}`;
  if (encoder.encode(raw).byteLength > 8192) {
    throw new Error("Git 登录凭据过长。");
  }
  return `Basic ${base64Utf8(raw)}`;
}

export function buildGitHubBasicAuthorization(token?: string): string | null {
  const value = token?.trim();
  if (!value) return null;
  if (value.length > 4096 || /[^\x21-\x7e]/.test(value)) {
    throw new Error("GitHub Token 格式无效。");
  }
  return buildGitBasicAuthorization("x-access-token", value);
}

function emit(
  callback: ((progress: GitBundleProgress) => void) | undefined,
  progress: GitBundleProgress
): void {
  callback?.(progress);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("任务已取消。", "AbortError");
  }
}

function safeFileName(value: string): string {
  return (
    value
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "repository"
  );
}

function concatenateBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function parsePackHeader(header: Uint8Array): PackHeaderInfo {
  if (header.byteLength < 12) {
    throw new Error("Git Pack Header 不完整。");
  }
  const magic = decoder.decode(header.subarray(0, 4));
  if (magic !== "PACK") {
    throw new Error(`无效 Git Pack Magic：${magic}`);
  }
  const view = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength
  );
  const version = view.getUint32(4, false);
  if (version !== 2 && version !== 3) {
    throw new Error(`不支持的 Git Pack 版本：${version}`);
  }
  const objectCount = view.getUint32(8, false);
  if (!objectCount) {
    throw new Error("Git Pack 不包含任何对象。");
  }
  return { version, objectCount };
}

export function buildGitBundleHeader(
  branch: string,
  headOid: string,
  tags: Array<{ ref: string; oid: string }>
): Uint8Array {
  if (!/^[a-f0-9]{40}$/i.test(headOid)) {
    throw new Error("Bundle HEAD 不是有效的 SHA-1 OID。");
  }
  if (!branch || /\s/.test(branch)) {
    throw new Error("Bundle 分支名称无效。");
  }
  const lines = ["# v2 git bundle", `${headOid} refs/heads/${branch}`];
  for (const tag of tags) {
    if (tag.ref.endsWith("^{}")) continue;
    if (!tag.ref.startsWith("refs/tags/") || /\s/.test(tag.ref)) {
      throw new Error(`Bundle Tag ref 无效：${tag.ref}`);
    }
    if (!/^[a-f0-9]{40}$/i.test(tag.oid)) {
      throw new Error(`Bundle Tag OID 无效：${tag.ref}`);
    }
    lines.push(`${tag.oid} ${tag.ref}`);
  }
  lines.push(`${headOid} HEAD`, "");
  return encoder.encode(`${lines.join("\n")}\n`);
}

function buildUploadPackRequest(wants: string[]): Uint8Array {
  const uniqueWants = [...new Set(wants)];
  if (!uniqueWants.length) throw new Error("Smart HTTP 没有可请求的 Git refs。");
  const capabilities =
    "multi_ack_detailed side-band-64k ofs-delta agent=netfetch/2.0";
  const encodeLine = (text: string): Uint8Array => {
    const payload = encoder.encode(text);
    if (payload.byteLength + 4 > 0xffff) {
      throw new Error("Smart HTTP 请求 pkt-line 过大。");
    }
    const prefix = encoder.encode(
      (payload.byteLength + 4).toString(16).padStart(4, "0")
    );
    const line = new Uint8Array(prefix.byteLength + payload.byteLength);
    line.set(prefix, 0);
    line.set(payload, prefix.byteLength);
    return line;
  };
  return concatenateBytes([
    encodeLine(`want ${uniqueWants[0]} ${capabilities}\n`),
    ...uniqueWants.slice(1).map((oid) => encodeLine(`want ${oid}\n`)),
    encoder.encode("0000"),
    encodeLine("done\n")
  ]);
}

async function* singleBodyChunk(
  bytes: Uint8Array
): AsyncIterableIterator<Uint8Array> {
  yield bytes;
}

async function* countedBody(
  response: Response,
  onBytes: (bytes: number) => void
): AsyncGenerator<Uint8Array> {
  if (!response.body) return;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      onBytes(value.byteLength);
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

function createSmartHttpClient(
  config: TransportConfig,
  provider: "github" | "bydauto",
  repositoryUrl: string,
  owner: string,
  repo: string,
  stats: SmartHttpStats,
  authorization: string | null,
  outerSignal?: AbortSignal
): HttpClient {
  const repository = new URL(repositoryUrl);
  const expectedPrefix = `/${owner}/${repo}.git/`;
  const providerLabel = provider === "bydauto" ? "bydauto-gitpub" : "GitHub";

  async function request(input: GitHttpRequest): Promise<GitHttpResponse> {
    const upstreamUrl = new URL(input.url);
    if (
      upstreamUrl.origin !== repository.origin ||
      !upstreamUrl.pathname.startsWith(expectedPrefix)
    ) {
      throw new Error(`Smart HTTP 只允许当前 ${providerLabel} 仓库。`);
    }

    let operation: string;
    let workerPath: string;
    const workerBase = `api/git/smart-http/${provider}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    if (upstreamUrl.pathname === `${expectedPrefix}info/refs`) {
      if (upstreamUrl.searchParams.get("service") !== "git-upload-pack") {
        throw new Error("Smart HTTP 只允许 git-upload-pack。");
      }
      operation = "info/refs";
      workerPath = `${workerBase}/info/refs?service=git-upload-pack`;
    } else if (
      upstreamUrl.pathname === `${expectedPrefix}git-upload-pack`
    ) {
      operation = "git-upload-pack";
      workerPath = `${workerBase}/git-upload-pack`;
    } else {
      throw new Error(`Smart HTTP 拒绝未支持的路径：${upstreamUrl.pathname}`);
    }

    let requestBody: Uint8Array | undefined;
    if (input.body) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of input.body) chunks.push(chunk);
      requestBody = concatenateBytes(chunks);
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.headers || {})) {
      const normalized = key.toLowerCase();
      if (
        value &&
        ["accept", "content-type", "git-protocol"].includes(normalized)
      ) {
        headers[normalized] = value;
      }
    }
    if (authorization) {
      headers.authorization = authorization;
    }

    stats.requests += 1;
    const response = await fetch(backendEndpoint(config, workerPath), {
      method: input.method || "GET",
      headers,
      body: requestBody as BodyInit | undefined,
      credentials: "include",
      cache: "no-store",
      signal: outerSignal || input.signal
    });
    if (
      response.status === 401 &&
      !response.headers.has("x-netfetch-upstream")
    ) {
      window.dispatchEvent(new Event("netfetch:unauthorized"));
    }
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    return {
      url: input.url,
      method: operation,
      headers: responseHeaders,
      body: countedBody(response, (bytes) => {
        stats.responseBytes += bytes;
        config.onBytes?.({
          url: backendEndpoint(config, workerPath),
          route: "gateway",
          bytes,
          label: `${providerLabel} Smart HTTP · ${operation}`
        });
      }),
      statusCode: response.status,
      statusMessage: response.statusText
    };
  }

  return { request };
}

function defaultBranchFromRefs(refs: ServerRef[]): string | null {
  const head = refs.find(
    (item) => item.ref === "HEAD" && item.target?.startsWith("refs/heads/")
  );
  if (head?.target) return head.target.slice("refs/heads/".length);
  const headOid = refs.find((item) => item.ref === "HEAD")?.oid;
  const matching = headOid
    ? refs.find(
        (item) =>
          item.ref.startsWith("refs/heads/") && item.oid === headOid
      )
    : null;
  return matching?.ref.slice("refs/heads/".length) || null;
}

async function readResponsePreview(
  body: AsyncIterableIterator<Uint8Array> | undefined,
  maxBytes = 16 * 1024
): Promise<string> {
  if (!body) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    if (total >= maxBytes) break;
    const remaining = maxBytes - total;
    const part =
      chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    chunks.push(part);
    total += part.byteLength;
  }
  return decoder.decode(concatenateBytes(chunks));
}

export class BundlePackWriter {
  private hasher: Awaited<ReturnType<typeof createSHA1>> | null = null;
  private tail: Uint8Array = new Uint8Array();
  private headerSample: Uint8Array = new Uint8Array();
  private headerInfo: PackHeaderInfo | null = null;
  private totalBytes = 0;

  constructor(
    private readonly writable: FileSystemWritableFileStream,
    private readonly onPackBytes: (bytes: number) => void
  ) {}

  async init(): Promise<void> {
    this.hasher = await createSHA1();
    this.hasher.init();
  }

  private async writeOutgoing(bytes: Uint8Array): Promise<void> {
    if (!bytes.byteLength) return;
    this.hasher!.update(bytes);
    await this.writable.write(bytes as any);
  }

  async push(chunk: Uint8Array): Promise<void> {
    if (!chunk.byteLength) return;
    this.totalBytes += chunk.byteLength;
    if (this.headerSample.byteLength < 12) {
      const take = chunk.subarray(
        0,
        Math.min(chunk.byteLength, 12 - this.headerSample.byteLength)
      );
      this.headerSample = concatenateBytes([this.headerSample, take]);
      if (this.headerSample.byteLength === 12 && !this.headerInfo) {
        this.headerInfo = parsePackHeader(this.headerSample);
      }
    }

    const combinedLength = this.tail.byteLength + chunk.byteLength;
    if (combinedLength <= 20) {
      this.tail = concatenateBytes([this.tail, chunk]);
    } else {
      const cut = combinedLength - 20;
      if (cut <= this.tail.byteLength) {
        await this.writeOutgoing(this.tail.subarray(0, cut));
        this.tail = concatenateBytes([this.tail.subarray(cut), chunk]);
      } else {
        await this.writeOutgoing(this.tail);
        const takeFromChunk = cut - this.tail.byteLength;
        await this.writeOutgoing(chunk.subarray(0, takeFromChunk));
        this.tail = chunk.slice(takeFromChunk);
      }
    }
    this.onPackBytes(this.totalBytes);
  }

  async finish(): Promise<{
    packBytes: number;
    packSha: string;
    objectCount: number;
  }> {
    if (!this.headerInfo) {
      this.headerInfo = parsePackHeader(this.headerSample);
    }
    if (this.tail.byteLength !== 20 || this.totalBytes < 32) {
      throw new Error("Git Pack 不完整：缺少 20 字节 Trailer。");
    }
    const payloadSha = await this.hasher!.digest("hex");
    const trailerSha = bytesToHex(this.tail);
    if (payloadSha !== trailerSha) {
      throw new Error(
        `Git Pack Trailer 校验失败：期望 ${trailerSha}，实际 ${payloadSha}。`
      );
    }
    await this.writable.write(this.tail as any);
    return {
      packBytes: this.totalBytes,
      packSha: trailerSha,
      objectCount: this.headerInfo.objectCount
    };
  }
}

async function consumeUploadPackResponse(
  response: GitHttpResponse,
  writer: BundlePackWriter,
  onSideband: (text: string) => void,
  providerLabel: string,
  signal?: AbortSignal
): Promise<void> {
  if (response.statusCode !== 200) {
    const preview = await readResponsePreview(response.body);
    throw new Error(
      `${providerLabel} Smart HTTP 返回 HTTP ${response.statusCode}${preview ? `：${preview.replace(/\s+/g, " ").slice(0, 180)}` : ""}`
    );
  }
  const contentType = (
    response.headers?.["content-type"] || ""
  ).toLowerCase();
  if (!contentType.startsWith("application/x-git-upload-pack-result")) {
    throw new Error(
      `${providerLabel} Smart HTTP 返回了异常的 Content-Type：${contentType || "无"}`
    );
  }
  if (!response.body) {
    throw new Error(`${providerLabel} Smart HTTP 响应没有 Pack 内容。`);
  }

  let buffered: Uint8Array = new Uint8Array();
  for await (const incoming of response.body) {
    throwIfAborted(signal);
    buffered = concatenateBytes([buffered, incoming]);
    while (buffered.byteLength >= 4) {
      const header = String.fromCharCode(
        buffered[0],
        buffered[1],
        buffered[2],
        buffered[3]
      );
      const length = Number.parseInt(header, 16);
      if (!Number.isFinite(length)) {
        throw new Error(`无效 Git pkt-line 长度：${header}`);
      }
      if (length < 4) {
        buffered = buffered.slice(4);
        continue;
      }
      if (buffered.byteLength < length) break;
      const payload = buffered.subarray(4, length);
      buffered = buffered.slice(length);
      const band = payload[0];
      if (band === 1) {
        await writer.push(payload.subarray(1));
      } else if (band === 2) {
        const text = decoder.decode(payload.subarray(1)).trim();
        if (text) onSideband(text);
      } else if (band === 3) {
        const text = decoder.decode(payload.subarray(1)).trim();
        throw new Error(
          `${providerLabel} upload-pack 错误：${text || "未知错误"}`
        );
      } else {
        const text = decoder.decode(payload).trim();
        if (text.startsWith("ERR ")) {
          throw new Error(`${providerLabel} upload-pack 错误：${text}`);
        }
      }
    }
  }
  if (buffered.byteLength) {
    throw new Error(
      `${providerLabel} Smart HTTP 响应包含不完整的 pkt-line。`
    );
  }
}

const BUNDLE_ROOT = "/bundles";

export async function cloneGitBundleSmart(
  options: SmartGitBundleOptions
): Promise<SmartGitBundleResult> {
  const provider = options.provider || "github";
  const providerLabel = provider === "bydauto" ? "bydauto-gitpub" : "GitHub";
  const parsed = parseGitUrl(
    options.url,
    provider === "bydauto"
      ? {
          allowInsecureHttp: true,
          defaultOrigin: BYDAUTO_UPSTREAM_ORIGIN
        }
      : {}
  );
  if (provider === "github") {
    if (parsed.host !== "github.com" || parsed.segments.length !== 2) {
      throw new Error("GitHub 页面仅支持 github.com/owner/repo 仓库。");
    }
  } else if (!BYDAUTO_INPUT_HOSTS.has(parsed.host)) {
    throw new Error(
      "bydauto-gitpub 页面仅支持 gcyim.byd.com:9443 或 183.238.10.188:9443 的仓库地址。"
    );
  }
  const owner = parsed.segments[0];
  const repo = parsed.repoName;
  const taskId = crypto.randomUUID();
  const taskRoot = `${BUNDLE_ROOT}/${taskId}`;
  const rootHandle = await getNetfetchOpfsRoot(true);
  const fs = new OpfsFs(rootHandle);
  const fsPromises = fs.promises;
  const upstreamUrl =
    provider === "bydauto"
      ? `${BYDAUTO_UPSTREAM_ORIGIN}/${owner}/${repo}.git`
      : `https://github.com/${owner}/${repo}.git`;
  const stats: SmartHttpStats = { requests: 0, responseBytes: 0 };
  let authorization: string | null;
  if (provider === "bydauto") {
    const username = options.username?.trim() || "";
    const password = options.password || "";
    if (Boolean(username) !== Boolean(password)) {
      throw new Error(
        "认证输入不完整：bydauto-gitpub 用户名和密码/访问令牌需要同时填写。"
      );
    }
    authorization =
      username && password
        ? buildGitBasicAuthorization(username, password)
        : null;
  } else {
    authorization = buildGitHubBasicAuthorization(options.token);
  }
  const http = createSmartHttpClient(
    options.config,
    provider,
    upstreamUrl,
    owner,
    repo,
    stats,
    authorization,
    options.signal
  );
  const startedAt = performance.now();
  let packStartedAt = startedAt;
  let lastPackProgressAt = 0;
  let receivedPackBytes = 0;
  let sideband: string | null = null;
  let lastMessage = "正在读取远程 Git refs…";

  const notify = (
    stage: GitBundleProgress["stage"],
    message: string,
    indeterminate = true,
    percent = 0
  ) => {
    const now = performance.now();
    const elapsedMs = Math.max(0, now - startedAt);
    const speedElapsed = Math.max(
      0.001,
      (now - packStartedAt) / 1000
    );
    emit(options.onProgress, {
      stage,
      message,
      indeterminate,
      percent,
      receivedPackBytes,
      responseBytes: stats.responseBytes,
      bytesPerSecond: receivedPackBytes / speedElapsed,
      elapsedMs,
      protocolRequests: stats.requests,
      sideband
    });
  };

  try {
    notify(
      "refs",
      `GET info/refs：读取 ${providerLabel} 默认分支、目标分支与全部 Tag…`
    );
    const serverRefs = await git.listServerRefs({
      http,
      url: upstreamUrl,
      protocolVersion: 1,
      symrefs: true,
      peelTags: true
    });
    throwIfAborted(options.signal);
    notify("refs", "已获取远程 refs，正在确定目标分支…");

    const headRefs = serverRefs.filter(
      (item) =>
        item.ref.startsWith("refs/heads/") &&
        !item.ref.endsWith("^{}") &&
        /^[a-f0-9]{40}$/i.test(item.oid)
    );
    const tagRefs = serverRefs.filter(
      (item) =>
        item.ref.startsWith("refs/tags/") &&
        !item.ref.endsWith("^{}") &&
        /^[a-f0-9]{40}$/i.test(item.oid)
    );
    const defaultBranch = defaultBranchFromRefs(serverRefs);
    const checkoutBranch = options.branch?.trim() || defaultBranch;
    if (!checkoutBranch) {
      throw new Error("远程仓库没有可识别的默认分支。");
    }
    const selectedHead = headRefs.find(
      (item) => item.ref === `refs/heads/${checkoutBranch}`
    );
    if (!selectedHead) {
      throw new Error(
        `目标分支 ${checkoutBranch} 不存在于 ${providerLabel} refs 中。`
      );
    }
    if (!/^[a-f0-9]{40}$/i.test(selectedHead.oid)) {
      throw new Error("当前仅支持 SHA-1 Git 仓库。");
    }

    const header = buildGitBundleHeader(
      checkoutBranch,
      selectedHead.oid,
      tagRefs
    );
    const fileName = `${safeFileName(repo)}-${safeFileName(checkoutBranch)}.bundle`;
    const filePath = `${taskRoot}/${fileName}`;
    const writable = await fsPromises.openWritable(filePath);
    await writable.write(header as any);
    lastMessage = `POST git-upload-pack：请求分支 ${checkoutBranch} 与 ${tagRefs.length} 个 Tag 的完整 Pack…`;
    notify("pack", lastMessage);

    const wants = [
      selectedHead.oid,
      ...tagRefs.map((tag) => tag.oid)
    ];
    const uploadRequest = buildUploadPackRequest(wants);
    packStartedAt = performance.now();
    const packResponse = await http.request({
      url: `${upstreamUrl}/git-upload-pack`,
      method: "POST",
      headers: {
        accept: "application/x-git-upload-pack-result",
        "content-type": "application/x-git-upload-pack-request"
      },
      body: singleBodyChunk(uploadRequest),
      signal: options.signal
    });
    const writer = new BundlePackWriter(writable, (bytes) => {
      receivedPackBytes = bytes;
      const now = performance.now();
      if (now - lastPackProgressAt < 100) return;
      lastPackProgressAt = now;
      notify(
        "pack",
        `正在接收 Git Pack：${(bytes / 1048576).toFixed(1)} MB`
      );
    });
    await writer.init();
    try {
      await consumeUploadPackResponse(
        packResponse,
        writer,
        (text) => {
          sideband = text;
          notify("pack", "正在接收 Git Pack…");
        },
        providerLabel,
        options.signal
      );
      notify("verify", "正在校验 Pack Trailer SHA-1…");
      const finished = await writer.finish();
      await writable.close();
      throwIfAborted(options.signal);

      const stat = await fsPromises.stat(filePath);
      const bundleBytes = header.byteLength + finished.packBytes;
      if (stat.size !== bundleBytes) {
        throw new Error(
          `Bundle 写入大小不一致：期望 ${bundleBytes}，实际 ${stat.size}。`
        );
      }
      const elapsedMs = Math.max(0, performance.now() - startedAt);
      const result: SmartGitBundleResult = {
        taskRoot,
        filePath,
        fileName,
        bundleBytes,
        packBytes: finished.packBytes,
        packSha: finished.packSha,
        objectCount: finished.objectCount,
        branch: checkoutBranch,
        defaultBranch: defaultBranch || checkoutBranch,
        headOid: selectedHead.oid,
        tags: tagRefs.map((tag) => tag.ref.slice("refs/tags/".length)),
        protocolRequests: stats.requests,
        responseBytes: stats.responseBytes,
        elapsedMs
      };
      notify(
        "complete",
        `Bundle 已生成：${fileName}`,
        false,
        100
      );
      return result;
    } catch (error) {
      await writable.abort().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await fsPromises
      .rm(taskRoot, { recursive: true, force: true })
      .catch(() => undefined);
    throw error;
  }
}

export async function triggerGitBundleDownload(
  result: SmartGitBundleResult
): Promise<void> {
  const rootHandle = await getNetfetchOpfsRoot(false);
  const fs = new OpfsFs(rootHandle);
  const file = await fs.promises.getFile(result.filePath);
  const objectUrl = URL.createObjectURL(file);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = result.fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

export async function cleanupGitBundle(
  result: Pick<SmartGitBundleResult, "taskRoot"> | null
): Promise<void> {
  if (!result) return;
  const rootHandle = await getNetfetchOpfsRoot(false).catch(() => null);
  if (!rootHandle) return;
  const fs = new OpfsFs(rootHandle);
  await fs.promises
    .rm(result.taskRoot, { recursive: true, force: true })
    .catch(() => undefined);
}

export async function clearGitBundleCache(): Promise<void> {
  const rootHandle = await getNetfetchOpfsRoot(true);
  await rootHandle
    .removeEntry(BUNDLE_ROOT.replace(/^\/+/, ""), { recursive: true })
    .catch(() => undefined);
}
