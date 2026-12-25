export interface WorkerEnv {
  APP_LOGIN_PASSWORD?: string;
  SESSION_SECRET?: string;
  SESSION_TTL_SECONDS?: string;
  COOKIE_SECURE?: string;
  ALLOWED_ORIGINS?: string;
  BYDAUTO_GITPUB_ORIGIN?: string;
  ALLOWED_REGISTRY_HOSTS?: string;
  ALLOWED_AUTH_HOSTS?: string;
  API_REQUESTS_PER_MINUTE?: string;
  MAX_METADATA_BYTES_PER_HOUR?: string;
  MAX_REQUEST_BODY_BYTES?: string;
  MAX_METADATA_RESPONSE_BYTES?: string;
  MAX_CONFIG_BYTES?: string;
  MAX_RESOLVE_TOTAL_BYTES?: string;
  LOGIN_MAX_ATTEMPTS?: string;
}

export interface AuthStore {
  createSession(sid: string, exp: number): Promise<void>;
  hasSession(sid: string, exp: number): Promise<boolean>;
  revokeSession(sid: string): Promise<void>;
  reserveLogin(
    ip: string,
    now: number,
    windowMs: number,
    maxAttempts: number
  ): Promise<boolean>;
  clearLogin(ip: string): Promise<void>;
}

interface RuntimeConfig {
  password: string;
  sessionSecret: string;
  sessionTtlSeconds: number;
  cookieSecure: boolean;
  allowedOrigins: string[];
  bydautoOrigin: string | null;
  allowedRegistryHosts: Set<string>;
  allowedAuthHosts: Set<string>;
  requestsPerMinute: number;
  maxMetadataBytesPerHour: number;
  maxRequestBodyBytes: number;
  maxMetadataResponseBytes: number;
  maxConfigBytes: number;
  maxResolveTotalBytes: number;
  loginMaxAttempts: number;
}

interface SessionPayload {
  sid: string;
  iat: number;
  exp: number;
}

interface CorsResult {
  allowed: boolean;
  headers: Record<string, string>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json"
].join(", ");
const SESSION_COOKIE = "netfetch_session";
const LOGIN_WINDOW_MS = 15 * 60_000;
const MAX_SMART_HTTP_REQUEST_BYTES = 2 * 1024 * 1024;

const requestWindows = new Map<string, { count: number; resetAt: number }>();
const byteWindows = new Map<string, { bytes: number; resetAt: number }>();

function csv(value: string | undefined): string[] {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function positiveInt(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function isTruthy(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes"].includes(value.toLowerCase());
}

function normalizeBydautoOrigin(value: string | undefined): string | null {
  const trimmed = String(value || "").trim();
  if (!trimmed) return null;
  let origin: URL;
  try {
    origin = new URL(trimmed);
  } catch {
    throw new HttpError(500, "BYDAUTO_GITPUB_ORIGIN 不是有效 URL。");
  }
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new HttpError(
      500,
      "BYDAUTO_GITPUB_ORIGIN 必须是固定 HTTPS Origin，例如 https://gcyim.byd.com:9443。"
    );
  }
  return origin.origin;
}

function runtimeConfig(env: WorkerEnv): RuntimeConfig {
  const password = env.APP_LOGIN_PASSWORD || "";
  const sessionSecret = env.SESSION_SECRET || "";
  if (password && encoder.encode(sessionSecret).byteLength < 32) {
    throw new HttpError(500, "SESSION_SECRET 未配置或长度不足 32 字节。");
  }
  return {
    password,
    sessionSecret,
    sessionTtlSeconds: positiveInt(env.SESSION_TTL_SECONDS, 12 * 60 * 60),
    cookieSecure: isTruthy(env.COOKIE_SECURE, true),
    allowedOrigins: csv(env.ALLOWED_ORIGINS),
    bydautoOrigin: normalizeBydautoOrigin(env.BYDAUTO_GITPUB_ORIGIN),
    allowedRegistryHosts: new Set(
      csv(
        env.ALLOWED_REGISTRY_HOSTS ||
          "registry-1.docker.io,ghcr.io,quay.io,gcr.io,registry.k8s.io,cube-sandbox-cn.tencentcloudcr.com,cube-sandbox-image.tencentcloudcr.com"
      ).map((host) => host.toLowerCase())
    ),
    allowedAuthHosts: new Set(
      csv(env.ALLOWED_AUTH_HOSTS || "auth.docker.io").map((host) =>
        host.toLowerCase()
      )
    ),
    requestsPerMinute: positiveInt(env.API_REQUESTS_PER_MINUTE, 60),
    maxMetadataBytesPerHour: positiveInt(
      env.MAX_METADATA_BYTES_PER_HOUR,
      20 * 1024 * 1024
    ),
    maxRequestBodyBytes: positiveInt(env.MAX_REQUEST_BODY_BYTES, 64 * 1024),
    maxMetadataResponseBytes: positiveInt(
      env.MAX_METADATA_RESPONSE_BYTES,
      4 * 1024 * 1024
    ),
    maxConfigBytes: positiveInt(env.MAX_CONFIG_BYTES, 2 * 1024 * 1024),
    maxResolveTotalBytes: positiveInt(
      env.MAX_RESOLVE_TOTAL_BYTES,
      8 * 1024 * 1024
    ),
    loginMaxAttempts: positiveInt(env.LOGIN_MAX_ATTEMPTS, 10)
  };
}

function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

function checkRateLimit(request: Request, config: RuntimeConfig): void {
  const now = Date.now();
  const ip = clientIp(request);
  let requestWindow = requestWindows.get(ip);
  if (!requestWindow || now >= requestWindow.resetAt) {
    requestWindow = { count: 1, resetAt: now + 60_000 };
    requestWindows.set(ip, requestWindow);
  } else {
    requestWindow.count += 1;
    if (requestWindow.count > config.requestsPerMinute) {
      throw new HttpError(429, "请求过于频繁，请稍后重试。");
    }
  }

  const byteWindow = byteWindows.get(ip);
  if (byteWindow && now < byteWindow.resetAt) {
    if (byteWindow.bytes > config.maxMetadataBytesPerHour) {
      throw new HttpError(429, "该客户端的小请求元数据流量已达到小时上限。");
    }
  } else {
    byteWindows.set(ip, { bytes: 0, resetAt: now + 60 * 60_000 });
  }

  if (requestWindows.size > 2000) {
    for (const [key, value] of requestWindows) {
      if (value.resetAt <= now) requestWindows.delete(key);
    }
  }
  if (byteWindows.size > 2000) {
    for (const [key, value] of byteWindows) {
      if (value.resetAt <= now) byteWindows.delete(key);
    }
  }
}

function chargeMetadataBytes(
  request: Request,
  config: RuntimeConfig,
  bytes: number
): void {
  const now = Date.now();
  const ip = clientIp(request);
  let current = byteWindows.get(ip);
  if (!current || now >= current.resetAt) {
    current = { bytes: 0, resetAt: now + 60 * 60_000 };
    byteWindows.set(ip, current);
  }
  current.bytes += bytes;
  if (current.bytes > config.maxMetadataBytesPerHour) {
    throw new HttpError(429, "该客户端的小请求元数据流量已达到小时上限。");
  }
}

function corsResult(request: Request, url: URL, config: RuntimeConfig): CorsResult {
  const origin = request.headers.get("origin");
  if (!origin) return { allowed: true, headers: {} };
  const allowed =
    origin === url.origin ||
    config.allowedOrigins.includes("*") ||
    config.allowedOrigins.includes(origin);
  if (!allowed) return { allowed: false, headers: {} };
  if (origin === url.origin) return { allowed: true, headers: {} };
  return {
    allowed: true,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Accept, Authorization, Git-Protocol",
      "Access-Control-Expose-Headers": "X-NetFetch-Upstream",
      "Access-Control-Max-Age": "600",
      Vary: "Origin"
    }
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      ...extraHeaders
    }
  });
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return true;
  }
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized.includes(".") && !normalized.includes(":")) {
    return isPrivateIPv4(normalized);
  }
  if (!normalized.includes(":")) return true;
  if (normalized === "::" || normalized === "::1") return true;
  if (
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    /^fe[89ab]/.test(normalized)
  ) {
    return true;
  }
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return mapped ? isPrivateIPv4(mapped[1]) : false;
}

function validatePublicUrl(rawUrl: string | URL): URL {
  let url: URL;
  try {
    url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
  } catch {
    throw new HttpError(400, "无效的上游 URL。");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new HttpError(400, "上游地址必须是安全的 HTTPS URL。");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new HttpError(400, "拒绝访问本机或内部地址。");
  }
  const looksLikeIpv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
  const looksLikeIpv6 = hostname.includes(":");
  if (
    (looksLikeIpv4 || looksLikeIpv6) &&
    isPrivateAddress(hostname)
  ) {
    throw new HttpError(400, "拒绝访问私有 IP。");
  }
  return url;
}

async function readLimitedStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, `上游响应超过大小限制（${maxBytes} 字节）。`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function readLimitedResponse(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new HttpError(413, `上游响应超过大小限制（${maxBytes} 字节）。`);
  }
  if (!response.body) return new Uint8Array();
  return readLimitedStream(response.body, maxBytes);
}

interface SmallFetchResult {
  status: number;
  headers: Headers;
  body: Uint8Array;
  url: string;
  location: string | null;
  bytes: number;
}

async function fetchSmall(
  rawUrl: string | URL,
  {
    headers = {},
    method = "GET",
    body: requestBody,
    maxBytes,
    followRedirects = true,
    timeoutMs = 15_000
  }: {
    headers?: Record<string, string>;
    method?: string;
    body?: string;
    maxBytes: number;
    followRedirects?: boolean;
    timeoutMs?: number;
  }
): Promise<SmallFetchResult> {
  let currentUrl = validatePublicUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      const response = await fetch(currentUrl, {
        method,
        body: requestBody,
        headers: {
          "User-Agent": "BrowserDownloader/2.0",
          ...headers
        },
        redirect: "manual",
        signal: controller.signal
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location) {
          throw new HttpError(502, `上游返回 HTTP ${response.status}，但没有 Location。`);
        }
        const nextUrl = validatePublicUrl(new URL(location, currentUrl));
        if (!followRedirects) {
          return {
            status: response.status,
            headers: response.headers,
            body: new Uint8Array(),
            url: currentUrl.href,
            location: nextUrl.href,
            bytes: 0
          };
        }
        currentUrl = nextUrl;
        continue;
      }

      if (!followRedirects) {
        await response.body?.cancel().catch(() => undefined);
        return {
          status: response.status,
          headers: response.headers,
          body: new Uint8Array(),
          url: currentUrl.href,
          location: null,
          bytes: 0
        };
      }

      const bytes = await readLimitedResponse(response, maxBytes);
      return {
        status: response.status,
        headers: response.headers,
        body: bytes,
        url: currentUrl.href,
        location: null,
        bytes: bytes.byteLength
      };
    }
    throw new HttpError(508, "上游重定向次数过多。");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new HttpError(504, "上游请求超时。");
    }
    throw new HttpError(
      502,
      `上游请求失败：${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonBody(request: Request, maxBytes: number): Promise<any> {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maxBytes) throw new HttpError(413, "请求体过大。");
  if (!request.body) return {};
  const raw = await readLimitedStream(request.body, maxBytes).catch((error) => {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "无法读取请求体。");
  });
  try {
    return JSON.parse(decoder.decode(raw) || "{}");
  } catch {
    throw new HttpError(400, "请求体不是有效 JSON。");
  }
}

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

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized.padEnd(
    normalized.length + ((4 - (normalized.length % 4)) % 4),
    "="
  );
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function randomToken(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.byteLength ^ right.byteLength;
  const length = Math.max(left.byteLength, right.byteLength);
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] || 0) ^ (right[index] || 0);
  }
  return difference === 0;
}

function constantTimeStringEqual(left: string, right: string): boolean {
  return constantTimeEqual(encoder.encode(left), encoder.encode(right));
}

async function sha256(value: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as unknown as BufferSource
  );
  return new Uint8Array(digest);
}

async function signSession(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payload)
  );
  return bytesToBase64Url(new Uint8Array(signature));
}

function parseCookies(request: Request): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) cookies[name] = value;
  }
  return cookies;
}

function cookieHeader(
  value: string,
  maxAgeSeconds: number,
  secure: boolean
): string {
  return [
    `${SESSION_COOKIE}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
    secure ? "Secure" : ""
  ]
    .filter(Boolean)
    .join("; ");
}

async function parseSignedSession(
  request: Request,
  config: RuntimeConfig
): Promise<SessionPayload | null> {
  const token = parseCookies(request)[SESSION_COOKIE];
  if (!token) return null;
  const separator = token.indexOf(".");
  if (separator <= 0 || separator === token.length - 1) return null;
  const payload = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  const expected = await signSession(payload, config.sessionSecret);
  if (!constantTimeStringEqual(signature, expected)) return null;
  try {
    const parsed = JSON.parse(
      decoder.decode(base64UrlDecode(payload))
    ) as SessionPayload;
    const now = Math.floor(Date.now() / 1000);
    if (
      typeof parsed?.sid !== "string" ||
      !Number.isInteger(parsed?.exp) ||
      parsed.exp <= now
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function isAuthenticated(
  request: Request,
  config: RuntimeConfig,
  store: AuthStore
): Promise<boolean> {
  if (!config.password) return true;
  const session = await parseSignedSession(request, config);
  if (!session) return false;
  return store.hasSession(session.sid, session.exp);
}

async function requireAuthenticated(
  request: Request,
  config: RuntimeConfig,
  store: AuthStore
): Promise<void> {
  if (!(await isAuthenticated(request, config, store))) {
    throw new HttpError(401, "请先登录。");
  }
}

function parseAuthChallenge(
  header: string | null
): Record<string, string> | null {
  if (!header) return null;
  const match = header.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*(.*)$/);
  if (!match) return null;
  const params: Record<string, string> = {};
  const expression =
    /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"((?:\\.|[^"])*)"|([^,\s]+))/g;
  let item: RegExpExecArray | null;
  while ((item = expression.exec(match[2]))) {
    params[item[1].toLowerCase()] = (item[2] ?? item[3] ?? "").replace(
      /\\(.)/g,
      "$1"
    );
  }
  return { scheme: match[1], ...params };
}

interface ImageReference {
  inputName: string;
  registryHost: string;
  metadataRegistryHost: string;
  useDockerHubMirror: boolean;
  repository: string;
  reference: string;
  tag: string;
  archiveRepo: string;
  displayName: string;
}

function parseImageReference(input: unknown, config: RuntimeConfig): ImageReference {
  let value = String(input || "").trim();
  if (!value || /\s/.test(value)) {
    throw new HttpError(400, "镜像名称不能为空或包含空格。");
  }
  const parts = value.split("/");
  const first = parts[0];
  const explicitRegistry =
    parts.length > 1 &&
    (first.includes(".") || first.includes(":") || first === "localhost");
  let registryHost = explicitRegistry ? first.toLowerCase() : "registry-1.docker.io";
  let imagePath = explicitRegistry ? parts.slice(1).join("/") : value;
  if (registryHost === "docker.io" || registryHost === "index.docker.io") {
    registryHost = "registry-1.docker.io";
  }
  if (!config.allowedRegistryHosts.has(registryHost)) {
    throw new HttpError(400, `Registry ${registryHost} 不在后端允许列表中。`);
  }

  let imageName = imagePath;
  let reference = "latest";
  const at = imagePath.lastIndexOf("@");
  if (at >= 0) {
    imageName = imagePath.slice(0, at);
    reference = imagePath.slice(at + 1);
    if (!/^sha256:[a-f0-9]{64}$/i.test(reference)) {
      throw new HttpError(400, "镜像 digest 格式不正确。");
    }
  } else {
    const lastSlash = imagePath.lastIndexOf("/");
    const colon = imagePath.lastIndexOf(":");
    if (colon > lastSlash) {
      imageName = imagePath.slice(0, colon);
      reference = imagePath.slice(colon + 1);
    }
    if (!/^[\w][\w.-]{0,127}$/.test(reference)) {
      throw new HttpError(400, "镜像 Tag 格式不正确。");
    }
  }

  const repositoryParts = imageName.split("/");
  if (
    !repositoryParts.length ||
    repositoryParts.some(
      (part) => !/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(part)
    )
  ) {
    throw new HttpError(400, "镜像 repository 名称格式不正确。");
  }
  if (registryHost === "registry-1.docker.io" && repositoryParts.length === 1) {
    repositoryParts.unshift("library");
  }
  const repository = repositoryParts.join("/");
  const tag = reference.startsWith("sha256:") ? "latest" : reference;
  const publicName =
    registryHost === "registry-1.docker.io" &&
    repository.startsWith("library/")
      ? repository.slice("library/".length)
      : repository;
  const archiveRepo =
    registryHost === "registry-1.docker.io"
      ? publicName
      : `${registryHost}/${repository}`;
  return {
    inputName: value,
    registryHost,
    metadataRegistryHost:
      registryHost === "registry-1.docker.io" ? "mirror.gcr.io" : registryHost,
    useDockerHubMirror: registryHost === "registry-1.docker.io",
    repository,
    reference,
    tag,
    archiveRepo,
    displayName: `${archiveRepo}:${tag}`
  };
}

function digestPath(digest: string): string {
  return encodeURIComponent(digest).replace(/%3A/gi, ":");
}

function bearer(token: string | null): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

interface Budget {
  bytes: number;
  add(value: number): void;
}

async function resolveRegistryAuth(
  parsed: ImageReference,
  config: RuntimeConfig,
  budget: Budget
) {
  if (parsed.useDockerHubMirror) {
    return { authInfo: null, registryStatus: 200 };
  }
  const response = await fetchSmall(`https://${parsed.metadataRegistryHost}/v2/`, {
    headers: { Accept: "application/json" },
    maxBytes: 128 * 1024
  });
  budget.add(response.bytes);
  const challenge = parseAuthChallenge(response.headers.get("www-authenticate"));
  if (response.status === 401 && challenge) {
    if (!challenge.realm) throw new HttpError(502, "Registry 认证挑战缺少 realm。");
    const realm = validatePublicUrl(challenge.realm);
    const realmHost = realm.hostname.toLowerCase();
    if (
      !config.allowedAuthHosts.has(realmHost) &&
      !config.allowedRegistryHosts.has(realmHost)
    ) {
      throw new HttpError(400, `认证服务 ${realm.hostname} 不在允许列表中。`);
    }
    if ((challenge.scheme || "").toLowerCase() !== "bearer") {
      throw new HttpError(
        422,
        `当前仅支持匿名 Bearer 认证，Registry 要求 ${challenge.scheme}。`
      );
    }
    return {
      authInfo: {
        realm: realm.href,
        service: challenge.service || "",
        scope: challenge.scope || ""
      },
      registryStatus: response.status
    };
  }
  if (response.status >= 200 && response.status < 300) {
    return { authInfo: null, registryStatus: response.status };
  }
  throw new HttpError(502, `Registry 探测失败（HTTP ${response.status}）。`);
}

async function getRegistryToken(
  parsed: ImageReference,
  authInfo: { realm: string; service: string } | null,
  budget: Budget
): Promise<string | null> {
  if (!authInfo) return null;
  const url = new URL(authInfo.realm);
  if (authInfo.service) url.searchParams.set("service", authInfo.service);
  url.searchParams.set("scope", `repository:${parsed.repository}:pull`);
  const response = await fetchSmall(url, {
    headers: { Accept: "application/json" },
    maxBytes: 256 * 1024
  });
  budget.add(response.bytes);
  if (response.status !== 200) {
    throw new HttpError(502, `认证服务返回 HTTP ${response.status}。`);
  }
  const body = JSON.parse(decoder.decode(response.body));
  const token = body.token || body.access_token;
  if (!token) throw new HttpError(502, "认证服务未返回 Token。");
  return token;
}

async function getManifest(
  parsed: ImageReference,
  reference: string,
  token: string | null,
  config: RuntimeConfig,
  budget: Budget
) {
  const url = `https://${parsed.metadataRegistryHost}/v2/${parsed.repository}/manifests/${digestPath(reference)}`;
  const response = await fetchSmall(url, {
    headers: { Accept: MANIFEST_ACCEPT, ...bearer(token) },
    maxBytes: config.maxMetadataResponseBytes
  });
  budget.add(response.bytes);
  if (response.status !== 200) {
    throw new HttpError(502, `获取 Manifest 失败（HTTP ${response.status}）。`);
  }
  return JSON.parse(decoder.decode(response.body));
}

interface DockerManifest {
  manifests?: Array<{
    digest: string;
    platform?: { os?: string; architecture?: string; variant?: string };
  }>;
  layers?: Array<{ digest: string; size?: number; mediaType?: string }>;
  config?: { digest: string };
}

function choosePlatform(manifest: DockerManifest, platformText: string) {
  if (!Array.isArray(manifest.manifests)) return manifest as any;
  const [os, architecture, variant] = platformText.split("/");
  const candidates = manifest.manifests.filter(
    (item) =>
      item.platform?.os === os && item.platform?.architecture === architecture
  );
  const selected = variant
    ? candidates.find((item) => item.platform?.variant === variant)
    : candidates.find((item) => !item.platform?.variant) || candidates[0];
  if (!selected) throw new HttpError(422, `镜像不支持 ${platformText} 平台。`);
  if (
    selected.platform?.os === "unknown" ||
    selected.platform?.architecture === "unknown"
  ) {
    throw new HttpError(422, "镜像索引中的平台信息不完整。");
  }
  return { descriptor: selected };
}

async function resolveDockerPlan(
  image: unknown,
  platform: unknown,
  config: RuntimeConfig
) {
  const platformText = String(platform || "");
  if (!/^[a-z0-9]+(?:\/[a-z0-9]+){1,2}$/.test(platformText)) {
    throw new HttpError(400, "平台参数格式不正确。");
  }
  const parsed = parseImageReference(image, config);
  const budget: Budget = {
    bytes: 0,
    add(value: number) {
      this.bytes += value;
      if (this.bytes > config.maxResolveTotalBytes) {
        throw new HttpError(413, "元数据总量超过单次解析限制。");
      }
    }
  };
  const resolved = await resolveRegistryAuth(parsed, config, budget);
  const token = await getRegistryToken(parsed, resolved.authInfo, budget);
  const indexOrManifest = await getManifest(
    parsed,
    parsed.reference,
    token,
    config,
    budget
  );
  const selected = choosePlatform(indexOrManifest, platformText);
  const manifest: DockerManifest = selected.descriptor?.digest
    ? await getManifest(
        parsed,
        selected.descriptor.digest,
        token,
        config,
        budget
      )
    : indexOrManifest;
  if (!Array.isArray(manifest.layers) || !manifest.config?.digest) {
    throw new HttpError(422, "镜像不是受支持的 Docker/OCI schema 2 manifest。");
  }
  if (!manifest.layers.length) {
    throw new HttpError(422, "暂不支持没有 Layer 的镜像。");
  }

  const configDigest = manifest.config.digest;
  if (!/^sha256:[a-f0-9]{64}$/i.test(configDigest)) {
    throw new HttpError(422, "镜像配置 digest 无效。");
  }
  const configUrl = `https://${parsed.metadataRegistryHost}/v2/${parsed.repository}/blobs/${digestPath(configDigest)}`;
  const configResponse = await fetchSmall(configUrl, {
    headers: bearer(token),
    maxBytes: config.maxConfigBytes
  });
  budget.add(configResponse.bytes);
  if (configResponse.status !== 200) {
    throw new HttpError(502, `获取镜像配置失败（HTTP ${configResponse.status}）。`);
  }
  const configHash = bytesToHex(await sha256(configResponse.body));
  if (`sha256:${configHash}` !== configDigest.toLowerCase()) {
    throw new HttpError(502, "镜像配置 SHA-256 校验失败。");
  }
  JSON.parse(decoder.decode(configResponse.body));

  const layers = [];
  const layerIds: string[] = [];
  let parentId = "";
  for (let index = 0; index < manifest.layers.length; index += 1) {
    const layer = manifest.layers[index];
    if (!/^sha256:[a-f0-9]{64}$/i.test(layer.digest || "")) {
      throw new HttpError(422, `Layer ${index + 1} digest 无效。`);
    }
    const id = bytesToHex(await sha256(`${parentId}\n${layer.digest}\n`));
    layerIds.push(id);
    parentId = id;
    const blobUrl = `https://${parsed.metadataRegistryHost}/v2/${parsed.repository}/blobs/${digestPath(layer.digest)}`;
    const redirect = await fetchSmall(blobUrl, {
      headers: bearer(token),
      maxBytes: 1,
      followRedirects: false
    });
    const directPublicBlob =
      parsed.useDockerHubMirror &&
      redirect.status >= 200 &&
      redirect.status < 300 &&
      !redirect.location;
    if (!redirect.location && !directPublicBlob) {
      throw new HttpError(
        422,
        `Layer ${index + 1} 没有返回独立 CDN 重定向；为遵守“大流量不经过后端”，后端拒绝转发 Layer 正文。`
      );
    }
    layers.push({
      index,
      digest: layer.digest,
      size: Number(layer.size) || 0,
      mediaType: layer.mediaType || "application/octet-stream",
      layerId: id,
      downloadUrl: redirect.location || blobUrl,
      suggestedName: `${parsed.displayName.replace(/[^a-zA-Z0-9._-]+/g, "-")}-layer-${index}.bin`
    });
  }

  const lastLayerId = layerIds[layerIds.length - 1];
  const archiveManifest = [
    {
      Config: `${configDigest.slice("sha256:".length)}.json`,
      RepoTags: [parsed.displayName],
      Layers: layerIds.map((id) => `${id}/layer.tar`)
    }
  ];
  const repositories = { [parsed.archiveRepo]: { [parsed.tag]: lastLayerId } };
  const fileName = `${parsed.displayName.replace(/[^a-zA-Z0-9._-]+/g, "-")}.tar`;
  return {
    plan: {
      taskId: crypto.randomUUID(),
      image: parsed.inputName,
      registryHost: parsed.registryHost,
      repository: parsed.repository,
      reference: parsed.reference,
      displayName: parsed.displayName,
      platform: platformText,
      fileName,
      configDigest,
      configBytesBase64: bytesToBase64(configResponse.body),
      layers,
      archiveManifest,
      repositories,
      totalCompressedBytes: layers.reduce((sum, layer) => sum + layer.size, 0)
    },
    metadataBytes: budget.bytes,
    registryStatus: resolved.registryStatus
  };
}

async function resolveSwhVault(
  swhid: string,
  budget: Budget
): Promise<any | null> {
  if (!/^swh:1:snp:[a-f0-9]{40}$/.test(swhid)) {
    throw new HttpError(400, "SWH Snapshot SWHID 格式不正确。");
  }
  const baseUrl = `https://archive.softwareheritage.org/api/1/vault/git-bare/${swhid}`;
  const rawUrl = `${baseUrl}/raw/`;
  const raw = await fetchSmall(rawUrl, {
    headers: { Accept: "application/octet-stream" },
    maxBytes: 1,
    followRedirects: false,
    timeoutMs: 20_000
  });
  budget.add(raw.bytes);
  if (raw.location) {
    return {
      fetch_url: raw.location,
      progress_message: null,
      id: 0,
      status: "done",
      swhid
    };
  }
  const rawContentType = (
    raw.headers.get("content-type") || ""
  ).toLowerCase();
  if (
    raw.status >= 200 &&
    raw.status < 300 &&
    !rawContentType.includes("text/html")
  ) {
    return {
      fetch_url: raw.url,
      progress_message: null,
      id: 0,
      status: "done",
      swhid
    };
  }

  const response = await fetchSmall(
    `${baseUrl}/`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      maxBytes: 128 * 1024,
      timeoutMs: 20_000
    }
  );
  budget.add(response.bytes);
  if (response.status === 404) return null;
  if (response.status < 200 || response.status >= 300) {
    throw new HttpError(502, `Software Heritage Vault 返回 HTTP ${response.status}。`);
  }
  const vaultText = decoder.decode(response.body);
  let vault: any;
  try {
    vault = JSON.parse(vaultText);
  } catch {
    return null;
  }
  if (vault.fetch_url) validatePublicUrl(vault.fetch_url);
  return vault;
}

async function handleSwhArchive(
  request: Request,
  config: RuntimeConfig
): Promise<unknown> {
  const body = await readJsonBody(request, config.maxRequestBodyBytes);
  const budget: Budget = {
    bytes: 0,
    add(value) {
      this.bytes += value;
    }
  };
  let swhid = typeof body.swhid === "string" ? body.swhid : "";
  let snapshot: string | null = null;
  if (!swhid) {
    const owner = String(body.owner || "");
    const repo = String(body.repo || "");
    if (
      !/^[A-Za-z0-9_.-]{1,100}$/.test(owner) ||
      !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)
    ) {
      throw new HttpError(400, "GitHub owner 或 repo 格式不正确。");
    }
    const origin = `https://github.com/${owner}/${repo}`;
    const query = `query { origin(url: "${origin}") { url latestSnapshot { swhid } } }`;
    const graphql = await fetchSmall(
      "https://archive.softwareheritage.org/graphql/",
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ query }),
        maxBytes: 256 * 1024
      }
    );
    budget.add(graphql.bytes);
    if (graphql.status !== 200) {
      throw new HttpError(502, `Software Heritage GraphQL 返回 HTTP ${graphql.status}。`);
    }
    const graphqlText = decoder.decode(graphql.body);
    let parsed: any;
    try {
      parsed = JSON.parse(graphqlText);
    } catch {
      console.error(
        "[swh-graphql]",
        graphql.status,
        graphql.url,
        graphql.headers.get("content-type") || "no-content-type",
        graphqlText.slice(0, 160)
      );
      throw new HttpError(502, "Software Heritage GraphQL 返回了非 JSON 响应。");
    }
    snapshot = parsed?.data?.origin?.latestSnapshot?.swhid || null;
    if (!snapshot) {
      chargeMetadataBytes(request, config, budget.bytes);
      return { ok: true, available: false, snapshot: null, vault: null };
    }
    swhid = snapshot;
  }
  const vault = await resolveSwhVault(swhid, budget);
  chargeMetadataBytes(request, config, budget.bytes);
  if (!vault) {
    return {
      ok: true,
      available: false,
      snapshot: swhid,
      vault: null
    };
  }
  return { ok: true, available: true, snapshot: swhid, vault };
}

async function handleCommitMeta(
  request: Request,
  url: URL,
  config: RuntimeConfig
): Promise<unknown> {
  const owner = url.searchParams.get("owner") || "";
  const repo = url.searchParams.get("repo") || "";
  const sha = url.searchParams.get("sha") || "";
  if (
    !/^[A-Za-z0-9_.-]{1,100}$/.test(owner) ||
    !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)
  ) {
    throw new HttpError(400, "GitHub owner 或 repo 格式不正确。");
  }
  if (!/^[a-f0-9]{40}$/i.test(sha)) {
    throw new HttpError(400, "commit SHA 格式不正确。");
  }
  const response = await fetchSmall(
    `https://github.com/${owner}/${repo}/commit/${sha}.json`,
    { maxBytes: 128 * 1024, timeoutMs: 10_000 }
  );
  chargeMetadataBytes(request, config, response.bytes);
  if (response.status !== 200) {
    throw new HttpError(
      422,
      `无法读取公开 commit 元数据（HTTP ${response.status}）。`
    );
  }
  let data: any;
  try {
    data = JSON.parse(decoder.decode(response.body));
  } catch {
    throw new HttpError(502, "GitHub commit 元数据不是有效 JSON。");
  }
  const commit = data?.payload?.commitRoute?.commit;
  if (!commit || commit.oid !== sha) {
    throw new HttpError(422, "GitHub 返回的 commit 元数据与请求 SHA 不一致。");
  }
  return {
    ok: true,
    sha,
    authoredDate: commit.authoredDate,
    committedDate: commit.committedDate
  };
}

const SMART_HTTP_PATH =
  /^\/api\/git\/smart-http\/(?:(github|bydauto)\/)?([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?\/(info\/refs|git-upload-pack)$/;

async function handleGitSmartHttp(
  request: Request,
  url: URL,
  match: RegExpMatchArray,
  config: RuntimeConfig,
  corsHeaders: Record<string, string>
): Promise<Response> {
  const [, explicitProvider, owner, repo, operation] = match;
  const provider = explicitProvider || "github";
  const normalizedRepo = repo.replace(/\.git$/i, "");
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner)) {
    throw new HttpError(400, "仓库所有者格式不正确。");
  }
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(normalizedRepo)) {
    throw new HttpError(400, "仓库名称格式不正确。");
  }
  const method = request.method.toUpperCase();
  let repositoryUrl: string;
  if (provider === "github") {
    repositoryUrl = `https://github.com/${owner}/${normalizedRepo}.git`;
  } else {
    if (!config.bydautoOrigin) {
      throw new HttpError(503, "BYDAUTO_GITPUB_ORIGIN 尚未配置。");
    }
    repositoryUrl = `${config.bydautoOrigin}/${owner}/${normalizedRepo}.git`;
  }
  let upstreamUrl: string;
  let upstreamMethod: string;
  let upstreamBody: Uint8Array | undefined;
  const upstreamHeaders = new Headers({
    Accept: "application/json",
    "User-Agent": "git/2.45.0"
  });
  const suppliedAuthorization = request.headers.get("authorization");
  if (suppliedAuthorization) {
    if (
      suppliedAuthorization.length > 4096 ||
      !/^Basic [A-Za-z0-9+/]+={0,2}$/i.test(suppliedAuthorization)
    ) {
      throw new HttpError(400, "Git Authorization 头格式不正确。");
    }
    upstreamHeaders.set("Authorization", suppliedAuthorization);
  }
  const gitProtocol = request.headers.get("git-protocol");
  if (gitProtocol) upstreamHeaders.set("Git-Protocol", gitProtocol);

  if (operation === "info/refs") {
    if (method !== "GET") throw new HttpError(405, "info/refs 仅支持 GET。");
    if (url.searchParams.get("service") !== "git-upload-pack") {
      throw new HttpError(400, "仅允许 service=git-upload-pack。");
    }
    upstreamUrl = `${repositoryUrl}/info/refs?service=git-upload-pack`;
    upstreamMethod = "GET";
    upstreamHeaders.set(
      "Accept",
      "application/x-git-upload-pack-advertisement"
    );
  } else {
    if (method !== "POST") {
      throw new HttpError(405, "git-upload-pack 仅支持 POST。");
    }
    const contentType = (
      request.headers.get("content-type") || ""
    ).toLowerCase();
    if (!contentType.startsWith("application/x-git-upload-pack-request")) {
      throw new HttpError(415, "无效的 git-upload-pack Content-Type。");
    }
    upstreamBody = request.body
      ? await readLimitedStream(request.body, MAX_SMART_HTTP_REQUEST_BYTES)
      : new Uint8Array();
    upstreamUrl = `${repositoryUrl}/git-upload-pack`;
    upstreamMethod = "POST";
    upstreamHeaders.set(
      "Accept",
      "application/x-git-upload-pack-result"
    );
    upstreamHeaders.set(
      "Content-Type",
      "application/x-git-upload-pack-request"
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl, {
      method: upstreamMethod,
      headers: upstreamHeaders,
      body: upstreamBody as unknown as BodyInit | undefined,
      redirect: "follow",
      signal: request.signal
    });
  } catch (error) {
    if (request.signal.aborted) {
      throw new DOMException("任务已取消。", "AbortError");
    }
    throw new HttpError(
      502,
      `Git Smart HTTP 请求失败：${error instanceof Error ? error.message : String(error)}`
    );
  }

  const responseHeaders = new Headers(corsHeaders);
  const contentType = upstream.headers.get("content-type");
  const contentLength = upstream.headers.get("content-length");
  if (contentType) responseHeaders.set("Content-Type", contentType);
  if (contentLength) responseHeaders.set("Content-Length", contentLength);
  responseHeaders.set("X-NetFetch-Upstream", provider);
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  responseHeaders.set("X-Frame-Options", "DENY");
  responseHeaders.set("Referrer-Policy", "no-referrer");

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders
  });
}

async function handleLogin(
  request: Request,
  config: RuntimeConfig,
  store: AuthStore
): Promise<Response> {
  if (!config.password) {
    return jsonResponse({ ok: true, authEnabled: false });
  }
  const allowed = await store.reserveLogin(
    clientIp(request),
    Date.now(),
    LOGIN_WINDOW_MS,
    config.loginMaxAttempts
  );
  if (!allowed) {
    throw new HttpError(429, "登录尝试过于频繁，请稍后再试。");
  }
  const body = await readJsonBody(request, config.maxRequestBodyBytes);
  const candidate =
    typeof body.password === "string" ? body.password : "";
  const [actualDigest, expectedDigest] = await Promise.all([
    sha256(candidate),
    sha256(config.password)
  ]);
  if (!constantTimeEqual(actualDigest, expectedDigest)) {
    throw new HttpError(401, "密码不正确。");
  }
  await store.clearLogin(clientIp(request));
  const now = Math.floor(Date.now() / 1000);
  const session: SessionPayload = {
    sid: randomToken(24),
    iat: now,
    exp: now + config.sessionTtlSeconds
  };
  await store.createSession(session.sid, session.exp);
  const payload = bytesToBase64Url(encoder.encode(JSON.stringify(session)));
  const token = `${payload}.${await signSession(payload, config.sessionSecret)}`;
  return jsonResponse(
    { ok: true, authEnabled: true, authenticated: true },
    200,
    {
      "Set-Cookie": cookieHeader(
        token,
        config.sessionTtlSeconds,
        config.cookieSecure
      )
    }
  );
}

async function handleLogout(
  request: Request,
  config: RuntimeConfig,
  store: AuthStore
): Promise<Response> {
  const session = await parseSignedSession(request, config);
  if (session) await store.revokeSession(session.sid);
  return jsonResponse(
    { ok: true },
    200,
    { "Set-Cookie": cookieHeader("", 0, config.cookieSecure) }
  );
}

export async function handleRequest(
  request: Request,
  env: WorkerEnv,
  store: AuthStore
): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) {
    return new Response("Not found", { status: 404 });
  }

  let config: RuntimeConfig;
  try {
    config = runtimeConfig(env);
  } catch (error) {
    return jsonResponse(
      { ok: false, error: error instanceof Error ? error.message : String(error) },
      error instanceof HttpError ? error.status : 500
    );
  }

  const cors = corsResult(request, url, config);
  if (!cors.allowed) {
    return jsonResponse(
      { ok: false, error: "该 Origin 未包含在 ALLOWED_ORIGINS 中。" },
      403
    );
  }
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors.headers });
  }

  try {
    if (url.pathname === "/api/health" && method === "GET") {
      return jsonResponse(
        {
          ok: true,
          name: "Browser Downloader API",
          version: "2.0.0",
          runtime: "cloudflare-workers",
          capabilities: ["git-commit-meta", "docker-resolve"],
          persistence: "sessions-only",
          time: new Date().toISOString()
        },
        200,
        cors.headers
      );
    }

    if (url.pathname === "/api/auth/status" && method === "GET") {
      return jsonResponse(
        {
          ok: true,
          authEnabled: Boolean(config.password),
          authenticated: await isAuthenticated(request, config, store)
        },
        200,
        cors.headers
      );
    }

    if (url.pathname === "/api/auth/login" && method === "POST") {
      const response = await handleLogin(request, config, store);
      for (const [key, value] of Object.entries(cors.headers)) {
        response.headers.set(key, value);
      }
      return response;
    }

    if (url.pathname === "/api/auth/logout" && method === "POST") {
      const response = await handleLogout(request, config, store);
      for (const [key, value] of Object.entries(cors.headers)) {
        response.headers.set(key, value);
      }
      return response;
    }

    if (url.pathname === "/api/proxy") {
      return jsonResponse(
        { ok: false, error: "未找到 API 接口。" },
        404,
        cors.headers
      );
    }

    checkRateLimit(request, config);

    if (
      url.pathname.startsWith("/api/git/") ||
      url.pathname.startsWith("/api/docker/")
    ) {
      await requireAuthenticated(request, config, store);
    }

    const smartHttpMatch = url.pathname.match(SMART_HTTP_PATH);
    if (smartHttpMatch) {
      return await handleGitSmartHttp(
        request,
        url,
        smartHttpMatch,
        config,
        cors.headers
      );
    }

    if (
      url.pathname === "/api/git/github-commit-meta" &&
      method === "GET"
    ) {
      return jsonResponse(
        await handleCommitMeta(request, url, config),
        200,
        cors.headers
      );
    }

    if (url.pathname === "/api/git/swh-archive" && method === "POST") {
      return jsonResponse(
        await handleSwhArchive(request, config),
        200,
        cors.headers
      );
    }

    if (url.pathname === "/api/docker/check" && method === "POST") {
      const body = await readJsonBody(request, config.maxRequestBodyBytes);
      const parsed = parseImageReference(body.image, config);
      const budget: Budget = {
        bytes: 0,
        add(value) {
          this.bytes += value;
        }
      };
      const resolved = await resolveRegistryAuth(parsed, config, budget);
      chargeMetadataBytes(request, config, budget.bytes);
      return jsonResponse(
        {
          ok: true,
          registryHost: parsed.registryHost,
          repository: parsed.repository,
          registryStatus: resolved.registryStatus,
          authHost: resolved.authInfo
            ? new URL(resolved.authInfo.realm).host
            : null,
          authScheme: resolved.authInfo ? "bearer" : "none"
        },
        200,
        cors.headers
      );
    }

    if (url.pathname === "/api/docker/resolve" && method === "POST") {
      const body = await readJsonBody(request, config.maxRequestBodyBytes);
      const result = await resolveDockerPlan(body.image, body.platform, config);
      chargeMetadataBytes(request, config, result.metadataBytes);
      return jsonResponse({ ok: true, ...result }, 200, cors.headers);
    }

    return jsonResponse(
      { ok: false, error: "未找到 API 接口。" },
      404,
      cors.headers
    );
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    if (status >= 500) {
      console.error("[api]", error instanceof Error ? error.message : String(error));
    }
    return jsonResponse(
      {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      },
      status,
      cors.headers
    );
  }
}
