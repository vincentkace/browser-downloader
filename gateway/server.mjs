#!/usr/bin/env node

import crypto from "node:crypto";
import dns from "node:dns/promises";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATIC_ROOT = path.resolve(__dirname, "..", "dist");
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 47821);
const ALLOWED_ORIGINS = csv(process.env.ALLOWED_ORIGINS || "*");
const ALLOWED_REGISTRY_HOSTS = new Set(
  csv(
    process.env.ALLOWED_REGISTRY_HOSTS ||
      "registry-1.docker.io,ghcr.io,quay.io,gcr.io,registry.k8s.io,cube-sandbox-cn.tencentcloudcr.com,cube-sandbox-image.tencentcloudcr.com"
  ).map((value) => value.toLowerCase())
);
const ALLOWED_AUTH_HOSTS = new Set(
  csv(process.env.ALLOWED_AUTH_HOSTS || "auth.docker.io").map((value) =>
    value.toLowerCase()
  )
);
const REQUESTS_PER_MINUTE = positiveInt(
  process.env.API_REQUESTS_PER_MINUTE,
  60
);
const MAX_METADATA_BYTES_PER_HOUR = positiveInt(
  process.env.MAX_METADATA_BYTES_PER_HOUR,
  20 * 1024 * 1024
);
const MAX_REQUEST_BODY_BYTES = positiveInt(
  process.env.MAX_REQUEST_BODY_BYTES,
  64 * 1024
);
const MAX_METADATA_RESPONSE_BYTES = positiveInt(
  process.env.MAX_METADATA_RESPONSE_BYTES,
  4 * 1024 * 1024
);
const MAX_CONFIG_BYTES = positiveInt(
  process.env.MAX_CONFIG_BYTES,
  2 * 1024 * 1024
);
const MAX_RESOLVE_TOTAL_BYTES = positiveInt(
  process.env.MAX_RESOLVE_TOTAL_BYTES,
  8 * 1024 * 1024
);
const LOGIN_PASSWORD = process.env.APP_LOGIN_PASSWORD || "";
const SESSION_SECRET =
  process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const SESSION_TTL_SECONDS = positiveInt(
  process.env.SESSION_TTL_SECONDS,
  12 * 60 * 60
);
const COOKIE_SECURE = ["1", "true", "yes"].includes(
  String(process.env.COOKIE_SECURE || "").toLowerCase()
);
const TRUST_PROXY = ["1", "true", "yes"].includes(
  String(process.env.TRUST_PROXY || "").toLowerCase()
);
const LOGIN_MAX_ATTEMPTS = positiveInt(process.env.LOGIN_MAX_ATTEMPTS, 10);
const LOGIN_WINDOW_MS = 15 * 60_000;
const SESSION_COOKIE = "netfetch_session";
const AUTH_ENABLED = LOGIN_PASSWORD.length > 0;
const PASSWORD_DIGEST = crypto
  .createHash("sha256")
  .update(LOGIN_PASSWORD, "utf8")
  .digest();

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json"
].join(", ");

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

const requestWindows = new Map();
const byteWindows = new Map();
const loginWindows = new Map();
const activeSessions = new Map();

function csv(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = String(req.headers["x-forwarded-for"] || "")
      .split(",")[0]
      .trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || "unknown";
}

function checkRateLimit(req) {
  const now = Date.now();
  const ip = clientIp(req);
  const requestWindow = requestWindows.get(ip);
  if (!requestWindow || now >= requestWindow.resetAt) {
    requestWindows.set(ip, { count: 1, resetAt: now + 60_000 });
  } else {
    requestWindow.count += 1;
    if (requestWindow.count > REQUESTS_PER_MINUTE) {
      throw httpError(429, "请求过于频繁，请稍后重试。");
    }
  }

  const byteWindow = byteWindows.get(ip);
  if (!byteWindow || now >= byteWindow.resetAt) {
    byteWindows.set(ip, { bytes: 0, resetAt: now + 60 * 60_000 });
  } else if (byteWindow.bytes > MAX_METADATA_BYTES_PER_HOUR) {
    throw httpError(429, "该客户端的小请求元数据流量已达到小时上限。");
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

function chargeMetadataBytes(req, bytes) {
  const ip = clientIp(req);
  const now = Date.now();
  const current = byteWindows.get(ip);
  if (!current || now >= current.resetAt) {
    byteWindows.set(ip, { bytes, resetAt: now + 60 * 60_000 });
    return;
  }
  current.bytes += bytes;
  if (current.bytes > MAX_METADATA_BYTES_PER_HOUR) {
    throw httpError(429, "该客户端的小请求元数据流量已达到小时上限。");
  }
}

function checkLoginRateLimit(req) {
  const now = Date.now();
  const ip = clientIp(req);
  let current = loginWindows.get(ip);
  if (!current || now >= current.resetAt) {
    current = { attempts: 0, resetAt: now + LOGIN_WINDOW_MS };
    loginWindows.set(ip, current);
  }
  if (current.attempts >= LOGIN_MAX_ATTEMPTS) {
    throw httpError(429, "登录尝试过于频繁，请稍后再试。");
  }
  if (loginWindows.size > 2000) {
    for (const [key, value] of loginWindows) {
      if (value.resetAt <= now) loginWindows.delete(key);
    }
  }
  return current;
}

function safeDigestEqual(left, right) {
  return (
    left.length === right.length &&
    crypto.timingSafeEqual(left, right)
  );
}

function parseCookies(req) {
  const cookies = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) cookies[name] = value;
  }
  return cookies;
}

function signSessionPayload(payload) {
  return crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(payload)
    .digest("base64url");
}

function createSession() {
  const now = Math.floor(Date.now() / 1000);
  const session = {
    sid: crypto.randomBytes(24).toString("base64url"),
    iat: now,
    exp: now + SESSION_TTL_SECONDS
  };
  activeSessions.set(session.sid, session.exp);
  const payload = Buffer.from(JSON.stringify(session), "utf8").toString(
    "base64url"
  );
  return `${payload}.${signSessionPayload(payload)}`;
}

function verifySession(req) {
  if (!AUTH_ENABLED) return true;
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return false;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;
  const expected = signSessionPayload(payload);
  if (
    !safeDigestEqual(
      Buffer.from(signature, "utf8"),
      Buffer.from(expected, "utf8")
    )
  ) {
    return false;
  }
  try {
    const session = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    );
    const now = Math.floor(Date.now() / 1000);
    const valid =
      typeof session?.sid === "string" &&
      Number.isInteger(session?.exp) &&
      session.exp > now &&
      activeSessions.get(session.sid) === session.exp;
    if (!valid) {
      if (typeof session?.sid === "string") activeSessions.delete(session.sid);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function passwordMatches(candidate) {
  const digest = crypto
    .createHash("sha256")
    .update(String(candidate || ""), "utf8")
    .digest();
  return safeDigestEqual(digest, PASSWORD_DIGEST);
}

function cookieHeader(value, maxAgeSeconds) {
  return [
    `${SESSION_COOKIE}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
    COOKIE_SECURE ? "Secure" : ""
  ]
    .filter(Boolean)
    .join("; ");
}

function revokeCurrentSession(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return;
  const [payload] = token.split(".");
  if (!payload) return;
  try {
    const session = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8")
    );
    if (typeof session?.sid === "string") activeSessions.delete(session.sid);
  } catch {
    // An invalid cookie is simply cleared.
  }
}

function allowedOrigin(requestOrigin) {
  if (!requestOrigin) return "*";
  if (ALLOWED_ORIGINS.includes("*")) return requestOrigin;
  return ALLOWED_ORIGINS.includes(requestOrigin) ? requestOrigin : null;
}

function applyCors(req, res) {
  const origin = allowedOrigin(req.headers.origin);
  if (!origin) return false;
  res.setHeader("Access-Control-Allow-Origin", origin);
  if (req.headers.origin) {
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Git-Protocol"
  );
  res.setHeader("Access-Control-Max-Age", "600");
  return true;
}

function securityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", payload.length);
  res.setHeader("Cache-Control", "no-store");
  res.end(payload);
}

function isPrivateIPv4(address) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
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

function isPrivateAddress(address) {
  const normalized = address.toLowerCase();
  if (net.isIPv4(normalized)) return isPrivateIPv4(normalized);
  if (!net.isIPv6(normalized)) return true;
  if (normalized === "::" || normalized === "::1") return true;
  if (
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb")
  ) {
    return true;
  }
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return mapped ? isPrivateIPv4(mapped[1]) : false;
}

async function validatePublicUrl(rawUrl) {
  let url;
  try {
    url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
  } catch {
    throw httpError(400, "无效的上游 URL。");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw httpError(400, "上游地址必须是安全的 HTTPS URL。");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw httpError(400, "拒绝访问本机地址。");
  }
  if (net.isIP(hostname)) {
    if (isPrivateAddress(hostname)) throw httpError(400, "拒绝访问私有 IP。");
    return url;
  }
  const addresses = await dns.lookup(hostname, { all: true }).catch(() => []);
  if (!addresses.length) throw httpError(502, `无法解析上游域名：${hostname}`);
  if (addresses.some((item) => isPrivateAddress(item.address))) {
    throw httpError(400, "上游域名解析到了私有地址。");
  }
  return url;
}

async function readLimitedBody(response, maxBytes) {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw httpError(413, `上游响应超过大小限制（${maxBytes} 字节）。`);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw httpError(413, `上游响应超过大小限制（${maxBytes} 字节）。`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchSmall(
  rawUrl,
  {
    headers = {},
    method = "GET",
    body: requestBody = undefined,
    maxBytes = MAX_METADATA_RESPONSE_BYTES,
    followRedirects = true,
    timeoutMs = 15_000
  } = {}
) {
  let currentUrl = await validatePublicUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      const response = await fetch(currentUrl, {
        method,
        body: requestBody,
        headers: {
          "User-Agent": "BrowserDownloader/1.0",
          ...headers
        },
        redirect: "manual",
        signal: controller.signal
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!location) {
          throw httpError(502, `上游返回 HTTP ${response.status}，但没有 Location。`);
        }
        const nextUrl = await validatePublicUrl(new URL(location, currentUrl));
        if (!followRedirects) {
          return {
            status: response.status,
            headers: response.headers,
            body: Buffer.alloc(0),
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
          body: Buffer.alloc(0),
          url: currentUrl.href,
          location: null,
          bytes: 0
        };
      }

      const body = await readLimitedBody(response, maxBytes);
      return {
        status: response.status,
        headers: response.headers,
        body,
        url: currentUrl.href,
        location: null,
        bytes: body.length
      };
    }
    throw httpError(508, "上游重定向次数过多。");
  } catch (error) {
    if (error?.name === "AbortError") throw httpError(504, "上游请求超时。");
    if (error?.status) throw error;
    throw httpError(502, `上游请求失败：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function resolveSwhVault(swhid, budget) {
  if (!/^swh:1:snp:[a-f0-9]{40}$/.test(swhid)) {
    throw httpError(400, "SWH Snapshot SWHID 格式不正确。");
  }
  const response = await fetchSmall(
    `https://archive.softwareheritage.org/api/1/vault/git-bare/${swhid}/`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      maxBytes: 128 * 1024,
      timeoutMs: 20_000
    }
  );
  budget.add(response.bytes);
  if (response.status < 200 || response.status >= 300) {
    throw httpError(502, `Software Heritage Vault 返回 HTTP ${response.status}。`);
  }
  const vault = JSON.parse(response.body.toString("utf8"));
  if (vault.fetch_url) await validatePublicUrl(vault.fetch_url);
  return vault;
}

async function handleSwhArchive(req) {
  const body = await readJsonBody(req);
  const budget = { bytes: 0, add(value) { this.bytes += value; } };
  let swhid = typeof body.swhid === "string" ? body.swhid : "";
  let snapshot = null;
  if (!swhid) {
    const owner = String(body.owner || "");
    const repo = String(body.repo || "");
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
      throw httpError(400, "GitHub owner 或 repo 格式不正确。");
    }
    const origin = `https://github.com/${owner}/${repo}`;
    const query = `query { origin(url: "${origin}") { url latestSnapshot { swhid } } }`;
    const graphql = await fetchSmall("https://archive.softwareheritage.org/graphql/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      maxBytes: 256 * 1024,
      timeoutMs: 15_000
    });
    budget.add(graphql.bytes);
    if (graphql.status !== 200) {
      throw httpError(502, `Software Heritage GraphQL 返回 HTTP ${graphql.status}。`);
    }
    const parsed = JSON.parse(graphql.body.toString("utf8"));
    snapshot = parsed?.data?.origin?.latestSnapshot?.swhid || null;
    if (!snapshot) {
      chargeMetadataBytes(req, budget.bytes);
      return { ok: true, available: false, snapshot: null, vault: null };
    }
    swhid = snapshot;
  }
  const vault = await resolveSwhVault(swhid, budget);
  chargeMetadataBytes(req, budget.bytes);
  return {
    ok: true,
    available: true,
    snapshot: swhid,
    vault
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        reject(httpError(413, "请求体过大。"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(httpError(400, "请求体不是有效 JSON。"));
      }
    });
    req.on("error", reject);
  });
}

function parseAuthChallenge(header) {
  if (!header) return null;
  const match = header.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*(.*)$/);
  if (!match) return null;
  const params = {};
  const expression = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"((?:\\.|[^"])*)"|([^,\s]+))/g;
  let item;
  while ((item = expression.exec(match[2]))) {
    params[item[1].toLowerCase()] = (item[2] ?? item[3] ?? "").replace(/\\(.)/g, "$1");
  }
  return { scheme: match[1], ...params };
}

function parseImageReference(input) {
  let value = String(input || "").trim();
  if (!value || /\s/.test(value)) throw httpError(400, "镜像名称不能为空或包含空格。");
  const parts = value.split("/");
  const first = parts[0];
  const explicitRegistry =
    parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost");
  let registryHost = explicitRegistry ? first.toLowerCase() : "registry-1.docker.io";
  let imagePath = explicitRegistry ? parts.slice(1).join("/") : value;
  if (registryHost === "docker.io" || registryHost === "index.docker.io") {
    registryHost = "registry-1.docker.io";
  }
  if (!ALLOWED_REGISTRY_HOSTS.has(registryHost)) {
    throw httpError(400, `Registry ${registryHost} 不在后端允许列表中。`);
  }

  let imageName = imagePath;
  let reference = "latest";
  const at = imagePath.lastIndexOf("@");
  if (at >= 0) {
    imageName = imagePath.slice(0, at);
    reference = imagePath.slice(at + 1);
    if (!/^sha256:[a-f0-9]{64}$/i.test(reference)) throw httpError(400, "镜像 digest 格式不正确。");
  } else {
    const lastSlash = imagePath.lastIndexOf("/");
    const colon = imagePath.lastIndexOf(":");
    if (colon > lastSlash) {
      imageName = imagePath.slice(0, colon);
      reference = imagePath.slice(colon + 1);
    }
    if (!/^[\w][\w.-]{0,127}$/.test(reference)) throw httpError(400, "镜像 Tag 格式不正确。");
  }

  const repositoryParts = imageName.split("/");
  if (
    !repositoryParts.length ||
    repositoryParts.some((part) => !/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(part))
  ) {
    throw httpError(400, "镜像 repository 名称格式不正确。");
  }
  if (registryHost === "registry-1.docker.io" && repositoryParts.length === 1) {
    repositoryParts.unshift("library");
  }
  const repository = repositoryParts.join("/");
  const tag = reference.startsWith("sha256:") ? "latest" : reference;
  const publicName =
    registryHost === "registry-1.docker.io" && repository.startsWith("library/")
      ? repository.slice("library/".length)
      : repository;
  const archiveRepo =
    registryHost === "registry-1.docker.io" ? publicName : `${registryHost}/${repository}`;
  return {
    inputName: value,
    registryHost,
    repository,
    reference,
    tag,
    archiveRepo,
    displayName: `${archiveRepo}:${tag}`
  };
}

function digestPath(digest) {
  return encodeURIComponent(digest).replace(/%3A/gi, ":");
}

function bearer(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function resolveRegistryAuth(parsed, budget) {
  const response = await fetchSmall(`https://${parsed.registryHost}/v2/`, {
    headers: { Accept: "application/json" },
    maxBytes: 128 * 1024
  });
  budget.add(response.bytes);
  const challenge = parseAuthChallenge(response.headers.get("www-authenticate"));
  if (response.status === 401 && challenge) {
    if (!challenge.realm) throw httpError(502, "Registry 认证挑战缺少 realm。");
    const realm = await validatePublicUrl(challenge.realm);
    const realmHost = realm.hostname.toLowerCase();
    if (!ALLOWED_AUTH_HOSTS.has(realmHost) && !ALLOWED_REGISTRY_HOSTS.has(realmHost)) {
      throw httpError(400, `认证服务 ${realm.hostname} 不在允许列表中。`);
    }
    if (challenge.scheme.toLowerCase() !== "bearer") {
      throw httpError(422, `当前仅支持匿名 Bearer 认证，Registry 要求 ${challenge.scheme}。`);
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
  throw httpError(502, `Registry 探测失败（HTTP ${response.status}）。`);
}

async function getRegistryToken(parsed, authInfo, budget) {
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
    throw httpError(502, `认证服务返回 HTTP ${response.status}。`);
  }
  const body = JSON.parse(response.body.toString("utf8"));
  const token = body.token || body.access_token;
  if (!token) throw httpError(502, "认证服务未返回 Token。");
  return token;
}

async function getManifest(parsed, reference, token, budget) {
  const url = `https://${parsed.registryHost}/v2/${parsed.repository}/manifests/${digestPath(reference)}`;
  const response = await fetchSmall(url, {
    headers: { Accept: MANIFEST_ACCEPT, ...bearer(token) },
    maxBytes: MAX_METADATA_RESPONSE_BYTES
  });
  budget.add(response.bytes);
  if (response.status !== 200) {
    throw httpError(502, `获取 Manifest 失败（HTTP ${response.status}）。`);
  }
  return JSON.parse(response.body.toString("utf8"));
}

function choosePlatform(manifest, platformText) {
  if (!Array.isArray(manifest.manifests)) return manifest;
  const [os, architecture, variant] = platformText.split("/");
  const candidates = manifest.manifests.filter(
    (item) => item.platform?.os === os && item.platform?.architecture === architecture
  );
  const selected = variant
    ? candidates.find((item) => item.platform?.variant === variant)
    : candidates.find((item) => !item.platform?.variant) || candidates[0];
  if (!selected) throw httpError(422, `镜像不支持 ${platformText} 平台。`);
  if (selected.platform?.os === "unknown" || selected.platform?.architecture === "unknown") {
    throw httpError(422, "镜像索引中的平台信息不完整。");
  }
  return { descriptor: selected };
}

function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

async function resolveDockerPlan(image, platform) {
  if (!/^[a-z0-9]+(?:\/[a-z0-9]+){1,2}$/.test(platform)) {
    throw httpError(400, "平台参数格式不正确。");
  }
  const parsed = parseImageReference(image);
  const budget = {
    bytes: 0,
    add(value) {
      this.bytes += value;
      if (this.bytes > MAX_RESOLVE_TOTAL_BYTES) {
        throw httpError(413, "元数据总量超过单次解析限制。");
      }
    }
  };
  const resolved = await resolveRegistryAuth(parsed, budget);
  const token = await getRegistryToken(parsed, resolved.authInfo, budget);
  const indexOrManifest = await getManifest(parsed, parsed.reference, token, budget);
  const selected = choosePlatform(indexOrManifest, platform);
  const manifest = selected.descriptor?.digest
    ? await getManifest(parsed, selected.descriptor.digest, token, budget)
    : indexOrManifest;
  if (!Array.isArray(manifest.layers) || !manifest.config?.digest) {
    throw httpError(422, "镜像不是受支持的 Docker/OCI schema 2 manifest。");
  }
  if (!manifest.layers.length) throw httpError(422, "暂不支持没有 Layer 的镜像。");

  const configDigest = manifest.config.digest;
  if (!/^sha256:[a-f0-9]{64}$/i.test(configDigest)) throw httpError(422, "镜像配置 digest 无效。");
  const configUrl = `https://${parsed.registryHost}/v2/${parsed.repository}/blobs/${digestPath(configDigest)}`;
  const configResponse = await fetchSmall(configUrl, {
    headers: bearer(token),
    maxBytes: MAX_CONFIG_BYTES
  });
  budget.add(configResponse.bytes);
  if (configResponse.status !== 200) {
    throw httpError(502, `获取镜像配置失败（HTTP ${configResponse.status}）。`);
  }
  if (`sha256:${sha256Hex(configResponse.body)}` !== configDigest) {
    throw httpError(502, "镜像配置 SHA-256 校验失败。");
  }
  const configBytes = configResponse.body;
  const config = JSON.parse(configBytes.toString("utf8"));

  const layers = [];
  const layerIds = [];
  let parentId = "";
  for (let index = 0; index < manifest.layers.length; index += 1) {
    const layer = manifest.layers[index];
    if (!/^sha256:[a-f0-9]{64}$/i.test(layer.digest || "")) {
      throw httpError(422, `Layer ${index + 1} digest 无效。`);
    }
    const id = sha256Hex(Buffer.from(`${parentId}\n${layer.digest}\n`));
    layerIds.push(id);
    parentId = id;
    const blobUrl = `https://${parsed.registryHost}/v2/${parsed.repository}/blobs/${digestPath(layer.digest)}`;
    const redirect = await fetchSmall(blobUrl, {
      headers: bearer(token),
      maxBytes: 1,
      followRedirects: false
    });
    if (!redirect.location) {
      throw httpError(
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
      downloadUrl: redirect.location,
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
      platform,
      fileName,
      configDigest,
      configBytesBase64: configBytes.toString("base64"),
      layers,
      archiveManifest,
      repositories,
      totalCompressedBytes: layers.reduce((sum, layer) => sum + layer.size, 0)
    },
    metadataBytes: budget.bytes,
    registryStatus: resolved.registryStatus
  };
}

async function handleCommitMeta(req, url) {
  const owner = url.searchParams.get("owner") || "";
  const repo = url.searchParams.get("repo") || "";
  const sha = url.searchParams.get("sha") || "";
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
    throw httpError(400, "GitHub owner 或 repo 格式不正确。");
  }
  if (!/^[a-f0-9]{40}$/i.test(sha)) throw httpError(400, "commit SHA 格式不正确。");
  const response = await fetchSmall(
    `https://github.com/${owner}/${repo}/commit/${sha}.json`,
    { maxBytes: 128 * 1024, timeoutMs: 10_000 }
  );
  chargeMetadataBytes(req, response.bytes);
  if (response.status !== 200) {
    throw httpError(422, `无法读取公开 commit 元数据（HTTP ${response.status}）。`);
  }
  let data;
  try {
    data = JSON.parse(response.body.toString("utf8"));
  } catch {
    throw httpError(502, "GitHub commit 元数据不是有效 JSON。");
  }
  const commit = data?.payload?.commitRoute?.commit;
  if (!commit || commit.oid !== sha) {
    throw httpError(422, "GitHub 返回的 commit 元数据与请求 SHA 不一致。");
  }
  return {
    ok: true,
    sha,
    authoredDate: commit.authoredDate,
    committedDate: commit.committedDate
  };
}

async function serveStatic(req, res, pathname) {
  if (!["GET", "HEAD"].includes(req.method || "GET")) {
    sendJson(res, 405, { ok: false, error: "静态资源只支持 GET/HEAD。" });
    return;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, { ok: false, error: "无效路径。" });
    return;
  }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  let filePath = path.resolve(STATIC_ROOT, relative);
  if (filePath !== STATIC_ROOT && !filePath.startsWith(`${STATIC_ROOT}${path.sep}`)) {
    sendJson(res, 403, { ok: false, error: "禁止访问。" });
    return;
  }
  try {
    let fileStat = await stat(filePath);
    if (fileStat.isDirectory()) {
      filePath = path.join(filePath, "index.html");
      fileStat = await stat(filePath);
    }
    if (!fileStat.isFile()) throw new Error("not a file");
    const extension = path.extname(filePath).toLowerCase();
    res.statusCode = 200;
    res.setHeader("Content-Type", MIME_TYPES[extension] || "application/octet-stream");
    res.setHeader("Content-Length", fileStat.size);
    res.setHeader(
      "Cache-Control",
      filePath.includes(`${path.sep}assets${path.sep}`)
        ? "public, max-age=31536000, immutable"
        : "no-cache"
    );
    securityHeaders(res);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(filePath).pipe(res);
  } catch {
    sendJson(res, 404, { ok: false, error: "未找到静态页面，请先执行 npm run build。" });
  }
}

const server = http.createServer(async (req, res) => {
  securityHeaders(res);
  const corsAllowed = applyCors(req, res);
  const method = req.method || "GET";
  if (method === "OPTIONS") {
    res.statusCode = corsAllowed ? 204 : 403;
    res.end();
    return;
  }

  let url;
  try {
    url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  } catch {
    sendJson(res, 400, { ok: false, error: "无效请求地址。" });
    return;
  }

  if (!url.pathname.startsWith("/api/")) {
    await serveStatic(req, res, url.pathname);
    return;
  }

  if (!corsAllowed) {
    sendJson(res, 403, { ok: false, error: "该 Origin 未包含在 ALLOWED_ORIGINS 中。" });
    return;
  }

  if (url.pathname === "/api/health" && method === "GET") {
    sendJson(res, 200, {
      ok: true,
      name: "Browser Downloader API",
      version: "1.0.0",
      capabilities: ["git-commit-meta", "docker-resolve"],
      persistence: "none",
      time: new Date().toISOString()
    });
    return;
  }

  if (url.pathname === "/api/auth/status" && method === "GET") {
    sendJson(res, 200, {
      ok: true,
      authEnabled: AUTH_ENABLED,
      authenticated: verifySession(req)
    });
    return;
  }

  try {
    if (url.pathname === "/api/auth/login" && method === "POST") {
      if (!AUTH_ENABLED) {
        sendJson(res, 200, { ok: true, authEnabled: false });
        return;
      }
      const loginWindow = checkLoginRateLimit(req);
      const body = await readJsonBody(req);
      if (typeof body.password !== "string" || !passwordMatches(body.password)) {
        loginWindow.attempts += 1;
        throw httpError(401, "密码不正确。");
      }
      loginWindows.delete(clientIp(req));
      res.setHeader(
        "Set-Cookie",
        cookieHeader(createSession(), SESSION_TTL_SECONDS)
      );
      sendJson(res, 200, { ok: true, authEnabled: true, authenticated: true });
      return;
    }

    if (url.pathname === "/api/auth/logout" && method === "POST") {
      revokeCurrentSession(req);
      res.setHeader("Set-Cookie", cookieHeader("", 0));
      sendJson(res, 200, { ok: true });
      return;
    }

    checkRateLimit(req);

    if (
      (url.pathname.startsWith("/api/git/") ||
        url.pathname.startsWith("/api/docker/")) &&
      !verifySession(req)
    ) {
      throw httpError(401, "请先登录。");
    }

    if (url.pathname === "/api/git/github-commit-meta" && method === "GET") {
      sendJson(res, 200, await handleCommitMeta(req, url));
      return;
    }

    if (url.pathname === "/api/git/swh-archive" && method === "POST") {
      sendJson(res, 200, await handleSwhArchive(req));
      return;
    }

    if (url.pathname === "/api/docker/check" && method === "POST") {
      const body = await readJsonBody(req);
      const parsed = parseImageReference(body.image);
      const budget = { bytes: 0, add(value) { this.bytes += value; } };
      const resolved = await resolveRegistryAuth(parsed, budget);
      chargeMetadataBytes(req, budget.bytes);
      sendJson(res, 200, {
        ok: true,
        registryHost: parsed.registryHost,
        repository: parsed.repository,
        registryStatus: resolved.registryStatus,
        authHost: resolved.authInfo ? new URL(resolved.authInfo.realm).host : null,
        authScheme: resolved.authInfo ? "bearer" : "none"
      });
      return;
    }

    if (url.pathname === "/api/docker/resolve" && method === "POST") {
      const body = await readJsonBody(req);
      const result = await resolveDockerPlan(body.image, body.platform);
      chargeMetadataBytes(req, result.metadataBytes);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    sendJson(res, 404, { ok: false, error: "未找到 API 接口。" });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    if (status >= 500) console.error("[api]", error);
    if (!res.headersSent) {
      sendJson(res, status, {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
});

server.listen(PORT, HOST, () => {
  const displayHost = HOST === "0.0.0.0" ? "localhost" : HOST;
  console.log(`Browser Downloader API listening on http://${displayHost}:${PORT}`);
  console.log(`Static UI: http://${displayHost}:${PORT}`);
  console.log(`Registry allowlist: ${[...ALLOWED_REGISTRY_HOSTS].join(", ")}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
