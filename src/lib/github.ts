import {
  gitObjectSha,
  type GitObjectType,
  writeLooseObject,
  writeLooseObjectFromStream
} from "./git-objects";
import type { OpfsPromises } from "./opfs-fs";
import { backendJson, directFetch } from "./transport";
import type { TransportConfig } from "./types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const API_BASE = "https://api.github.com";
const MANIFEST_ACCEPT = "application/vnd.github+json";

interface GitHubRef {
  ref: string;
  object: { sha: string; type: string };
}

interface GitHubTreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
}

export interface ReconstructedTree {
  objects: Map<string, Uint8Array>;
  rootEntries: GitHubTreeEntry[];
  blobLocations: Map<string, { path: string; size?: number }>;
}

export interface GitHubMetrics {
  apiCalls: number;
  apiBytes: number;
  metadataRequests: number;
  rawBlobRequests: number;
  blobApiCalls: number;
  rateLimitRemaining: number | null;
  rateLimitReset: number | null;
}

function githubHeaders(token?: string): Record<string, string> {
  return {
    Accept: MANIFEST_ACCEPT,
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {})
  };
}

function parseNextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match) return match[1];
  }
  return null;
}

function timezoneFromIso(value: string): { epoch: number; offset: string } {
  const match = String(value).match(/(Z|[+-]\d\d:\d\d)$/);
  if (!match) throw new Error(`commit 时间缺少时区：${value}`);
  const epoch = Math.floor(Date.parse(value) / 1000);
  const offset = match[1] === "Z" ? "+0000" : match[1].replace(":", "");
  return { epoch, offset };
}

function identity(
  person: { name: string; email: string; date: string },
  offset: string
): string {
  return `${person.name} <${person.email}> ${Math.floor(Date.parse(person.date) / 1000)} ${offset}`;
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const absolute = Math.abs(minutes);
  const hours = Math.floor(absolute / 60);
  const remainder = absolute % 60;
  return `${sign}${String(hours).padStart(2, "0")}${String(remainder).padStart(2, "0")}`;
}

function preferredTimezones(): string[] {
  const preferredMinutes = [
    0, 480, -480, -420, -300, -360, -240, 540, 330, 60, 120, 180, 420, 600,
    720, -180, 240, 345, 270, 210, 570, 630, -600, -540, -270, -210, -120,
    300, 390, 450, 510, 660, 780, 840, -720
  ];
  const ordered: number[] = [];
  const seen = new Set<number>();
  for (const minutes of preferredMinutes) {
    if (!seen.has(minutes)) {
      seen.add(minutes);
      ordered.push(minutes);
    }
  }
  for (let minutes = -720; minutes <= 840; minutes += 15) {
    if (!seen.has(minutes)) {
      seen.add(minutes);
      ordered.push(minutes);
    }
  }
  return ordered.map(formatOffset);
}

const TIMEZONE_CANDIDATES = preferredTimezones();

function unsignedCommitCandidates(
  commit: any,
  authorOffset: string,
  committerOffset: string
): Uint8Array[] {
  const lines = [`tree ${commit.tree.sha}`];
  for (const parent of commit.parents || []) lines.push(`parent ${parent.sha}`);
  lines.push(`author ${identity(commit.author, authorOffset)}`);
  lines.push(`committer ${identity(commit.committer, committerOffset)}`);
  const base = `${lines.join("\n")}\n\n${commit.message}`;
  return [encoder.encode(base), encoder.encode(`${base}\n`)];
}

async function verifiedUnsignedCommit(
  commit: any,
  oid: string,
  authorOffset: string,
  committerOffset: string
): Promise<Uint8Array | null> {
  for (const candidate of unsignedCommitCandidates(
    commit,
    authorOffset,
    committerOffset
  )) {
    if ((await gitObjectSha("commit", candidate)) === oid) return candidate;
  }
  return null;
}

function buildGpgHeader(signature: string): string {
  const lines = signature.split("\n");
  return `gpgsig ${lines[0]}\n${lines
    .slice(1)
    .map((line) => ` ${line}\n`)
    .join("")}`;
}

function dirname(filePath: string): string {
  const index = filePath.lastIndexOf("/");
  return index < 0 ? "" : filePath.slice(0, index);
}

function basename(filePath: string): string {
  const index = filePath.lastIndexOf("/");
  return index < 0 ? filePath : filePath.slice(index + 1);
}

function gitTreeSort(
  left: { name: string; type: GitObjectType | "commit" },
  right: { name: string; type: GitObjectType | "commit" }
): number {
  const a = encoder.encode(`${left.name}${left.type === "tree" ? "/" : ""}`);
  const b = encoder.encode(`${right.name}${right.type === "tree" ? "/" : ""}`);
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}

function serializeTree(
  entries: Array<{
    mode: string;
    name: string;
    oid: string;
    type: GitObjectType | "commit";
  }>
): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const entry of [...entries].sort(gitTreeSort)) {
    const mode = entry.type === "tree" ? "40000" : entry.mode;
    parts.push(encoder.encode(`${mode} ${entry.name}\0`));
    parts.push(
      new Uint8Array(
        (entry.oid.match(/../g) || []).map((byte) => Number.parseInt(byte, 16))
      )
    );
  }
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

export class GitHubClient {
  readonly owner: string;
  readonly repo: string;
  readonly token?: string;
  readonly config: TransportConfig;
  readonly signal?: AbortSignal;
  readonly metrics: GitHubMetrics = {
    apiCalls: 0,
    apiBytes: 0,
    metadataRequests: 0,
    rawBlobRequests: 0,
    blobApiCalls: 0,
    rateLimitRemaining: null,
    rateLimitReset: null
  };
  readonly treeCache = new Map<string, ReconstructedTree>();
  readonly blobLocationCache = new Map<string, { path: string; commit: string; size?: number }>();

  constructor(
    owner: string,
    repo: string,
    config: TransportConfig,
    token?: string,
    signal?: AbortSignal
  ) {
    this.owner = owner;
    this.repo = repo;
    this.config = config;
    this.token = token?.trim() || undefined;
    this.signal = signal;
  }

  private apiHeaders(): Record<string, string> {
    return githubHeaders(this.token);
  }

  async apiJson<T>(url: string, label = "GitHub REST"): Promise<T> {
    const isApi = url.startsWith(API_BASE);
    const response = await directFetch(
      this.config,
      url,
      {
        headers: this.apiHeaders(),
        signal: this.signal
      },
      label
    );
    const text = await response.text();
    if (isApi) {
      this.metrics.apiCalls += 1;
      this.metrics.apiBytes += encoder.encode(text).byteLength;
      const remaining = response.headers.get("x-ratelimit-remaining");
      const reset = response.headers.get("x-ratelimit-reset");
      if (remaining !== null) this.metrics.rateLimitRemaining = Number(remaining);
      if (reset !== null) this.metrics.rateLimitReset = Number(reset);
    }
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`GitHub 返回了无法识别的响应（HTTP ${response.status}）。`);
    }
    if (!response.ok) {
      const message = body?.message || `GitHub 请求失败（HTTP ${response.status}）。`;
      throw new Error(message);
    }
    return body as T;
  }

  private async paginated<T>(initialUrl: string, label: string): Promise<T[]> {
    const results: T[] = [];
    let next: string | null = initialUrl;
    while (next) {
      const response = await directFetch(
        this.config,
        next,
        {
          headers: this.apiHeaders(),
          signal: this.signal
        },
        label
      );
      const text = await response.text();
      this.metrics.apiCalls += 1;
      this.metrics.apiBytes += encoder.encode(text).byteLength;
      const remaining = response.headers.get("x-ratelimit-remaining");
      const reset = response.headers.get("x-ratelimit-reset");
      if (remaining !== null) this.metrics.rateLimitRemaining = Number(remaining);
      if (reset !== null) this.metrics.rateLimitReset = Number(reset);
      let body: any;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(`GitHub 分页响应不是有效 JSON（HTTP ${response.status}）。`);
      }
      if (!response.ok) {
        throw new Error(body?.message || `GitHub 分页请求失败（HTTP ${response.status}）。`);
      }
      if (Array.isArray(body)) results.push(...body);
      next = parseNextLink(response.headers.get("link"));
    }
    return results;
  }

  async getRepository(): Promise<{
    default_branch: string;
    private: boolean;
    size: number;
  }> {
    return this.apiJson(
      `${API_BASE}/repos/${this.owner}/${this.repo}`,
      "GitHub repository metadata"
    );
  }

  async getRefs(): Promise<{
    heads: Array<{ ref: string; oid: string }>;
    tags: Array<{ ref: string; oid: string; type: string }>;
  }> {
    const base = `${API_BASE}/repos/${this.owner}/${this.repo}/git/matching-refs`;
    const [headRefs, tagRefs] = await Promise.all([
      this.paginated<GitHubRef>(`${base}/heads?per_page=100`, "GitHub branches"),
      this.paginated<GitHubRef>(`${base}/tags?per_page=100`, "GitHub tags")
    ]);
    return {
      heads: headRefs.map((item) => ({ ref: item.ref, oid: item.object.sha })),
      tags: tagRefs.map((item) => ({
        ref: item.ref,
        oid: item.object.sha,
        type: item.object.type
      }))
    };
  }

  async getCommitRaw(oid: string): Promise<Uint8Array> {
    const commit = await this.apiJson<any>(
      `${API_BASE}/repos/${this.owner}/${this.repo}/git/commits/${oid}`,
      "GitHub commit object"
    );
    if (commit.verification?.signature && commit.verification?.payload) {
      const payload = commit.verification.payload as string;
      const split = payload.indexOf("\n\n");
      if (split < 0) throw new Error(`签名 commit ${oid} 的 payload 格式异常。`);
      const signedHeaders = payload.slice(0, split);
      const message = payload.slice(split + 2);
      const base = `${signedHeaders}\n${buildGpgHeader(commit.verification.signature)}\n${message}`;
      for (const candidate of [
        encoder.encode(base),
        encoder.encode(`${base}\n`)
      ]) {
        if ((await gitObjectSha("commit", candidate)) === oid) return candidate;
      }
      throw new Error(`commit ${oid} 无法逐字节重建（可能存在未支持的原始 Git 头）。`);
    }

    let meta: { authoredDate: string; committedDate: string } | null = null;
    try {
      meta = await backendJson<{
        ok: true;
        authoredDate: string;
        committedDate: string;
      }>(
        this.config,
        `api/git/github-commit-meta?owner=${encodeURIComponent(this.owner)}&repo=${encodeURIComponent(this.repo)}&sha=${oid}`,
        { signal: this.signal },
        "GitHub commit timezone"
      );
    } catch (error) {
      if ((error as { name?: string })?.name === "AbortError") throw error;
    } finally {
      this.metrics.metadataRequests += 1;
    }
    if (meta) {
      const verified = await verifiedUnsignedCommit(
        commit,
        oid,
        timezoneFromIso(meta.authoredDate).offset,
        timezoneFromIso(meta.committedDate).offset
      );
      if (verified) return verified;
    }

    const utcOffsets = ["+0000", "-0000"];
    for (const zone of TIMEZONE_CANDIDATES) {
      const verified = await verifiedUnsignedCommit(commit, oid, zone, zone);
      if (verified) return verified;
    }
    for (const zone of TIMEZONE_CANDIDATES) {
      if (zone === "+0000") continue;
      for (const utc of utcOffsets) {
        const authorVerified = await verifiedUnsignedCommit(
          commit,
          oid,
          zone,
          utc
        );
        if (authorVerified) return authorVerified;
        const committerVerified = await verifiedUnsignedCommit(
          commit,
          oid,
          utc,
          zone
        );
        if (committerVerified) return committerVerified;
      }
    }
    const commonZones = TIMEZONE_CANDIDATES.slice(0, 12);
    for (const authorZone of commonZones) {
      for (const committerZone of commonZones) {
        if (authorZone === committerZone) continue;
        const verified = await verifiedUnsignedCommit(
          commit,
          oid,
          authorZone,
          committerZone
        );
        if (verified) return verified;
      }
    }
    throw new Error(`commit ${oid} 无法逐字节重建（可能存在未支持的原始 Git 头）。`);
  }

  async getTagRaw(oid: string): Promise<Uint8Array> {
    const tag = await this.apiJson<any>(
      `${API_BASE}/repos/${this.owner}/${this.repo}/git/tags/${oid}`,
      "GitHub tag object"
    );
    const tagger = tag.tagger;
    let candidates: Uint8Array[];
    if (tag.verification?.signature && tag.verification?.payload) {
      const payload = String(tag.verification.payload);
      const signature = String(tag.verification.signature);
      candidates = [
        encoder.encode(`${payload}${signature}`),
        encoder.encode(`${payload}\n${signature}`)
      ];
    } else {
      if (!tagger?.date) throw new Error(`tag ${oid} 缺少 tagger 元数据。`);
      const zone = timezoneFromIso(tagger.date).offset;
      const tags: string[] = [
        `object ${tag.object.sha}`,
        `type ${tag.object.type}`,
        `tag ${tag.tag}`,
        `tagger ${tagger.name} <${tagger.email}> ${Math.floor(Date.parse(tagger.date) / 1000)} ${zone}`
      ];
      const base = `${tags.join("\n")}\n\n${tag.message || ""}`;
      candidates = [encoder.encode(base), encoder.encode(`${base}\n`)];
    }
    for (const candidate of candidates) {
      if ((await gitObjectSha("tag", candidate)) === oid) return candidate;
    }
    throw new Error(`tag ${oid} 无法逐字节重建（可能存在不支持的签名格式）。`);
  }

  private async getTreeNonRecursive(oid: string): Promise<{
    sha: string;
    tree: GitHubTreeEntry[];
    truncated: boolean;
  }> {
    return this.apiJson(
      `${API_BASE}/repos/${this.owner}/${this.repo}/git/trees/${oid}`,
      "GitHub tree object"
    );
  }

  private async reconstructTreeObjects(oid: string): Promise<Map<string, Uint8Array>> {
    const tree = await this.getTreeNonRecursive(oid);
    const objects = new Map<string, Uint8Array>();
    const entries: Array<{
      mode: string;
      name: string;
      oid: string;
      type: GitObjectType | "commit";
    }> = [];
    for (const entry of tree.tree) {
      if (entry.type === "tree") {
        const child = await this.reconstructTreeObjects(entry.sha);
        for (const [childOid, bytes] of child) objects.set(childOid, bytes);
      }
      entries.push({
        mode: entry.mode,
        name: basename(entry.path),
        oid: entry.sha,
        type: entry.type
      });
    }
    const raw = serializeTree(entries);
    const actual = await gitObjectSha("tree", raw);
    if (actual !== oid) {
      throw new Error(`tree ${oid} 重建后 SHA 不匹配（${actual}）。`);
    }
    objects.set(oid, raw);
    return objects;
  }

  async getTreeRecursive(oid: string, commitOid: string): Promise<ReconstructedTree> {
    const cached = this.treeCache.get(oid);
    if (cached) {
      for (const [blobOid, location] of cached.blobLocations) {
        if (!this.blobLocationCache.has(blobOid)) {
          this.blobLocationCache.set(blobOid, { ...location, commit: commitOid });
        }
      }
      return cached;
    }
    const response = await this.apiJson<{
      sha: string;
      tree: GitHubTreeEntry[];
      truncated: boolean;
    }>(
      `${API_BASE}/repos/${this.owner}/${this.repo}/git/trees/${oid}?recursive=1`,
      "GitHub recursive tree"
    );
    let objects = new Map<string, Uint8Array>();
    if (response.truncated) {
      objects = await this.reconstructTreeObjects(oid);
    } else {
      interface Directory {
        expectedSha?: string;
        children: Array<{
          mode: string;
          name: string;
          oid: string;
          type: GitObjectType | "commit";
        }>;
      }
      const directories = new Map<string, Directory>();
      directories.set("", { expectedSha: oid, children: [] });
      for (const entry of response.tree) {
        const parent = dirname(entry.path);
        const name = basename(entry.path);
        if (!directories.has(parent)) directories.set(parent, { children: [] });
        directories.get(parent)!.children.push({
          mode: entry.mode,
          name,
          oid: entry.sha,
          type: entry.type
        });
        if (entry.type === "tree") {
          const existing = directories.get(entry.path) || { children: [] };
          existing.expectedSha = entry.sha;
          directories.set(entry.path, existing);
        }
      }
      const build = async (dirPath: string): Promise<string> => {
        const directory = directories.get(dirPath) || { children: [] };
        for (const child of directory.children) {
          if (child.type === "tree") {
            const childPath = dirPath ? `${dirPath}/${child.name}` : child.name;
            child.oid = await build(childPath);
          }
        }
        const raw = serializeTree(directory.children);
        const actual = await gitObjectSha("tree", raw);
        if (directory.expectedSha && actual !== directory.expectedSha) {
          throw new Error(`tree ${directory.expectedSha} 重建后 SHA 不匹配（${actual}）。`);
        }
        objects.set(actual, raw);
        return actual;
      };
      const rootSha = await build("");
      if (rootSha !== oid) throw new Error(`root tree ${oid} 重建失败。`);
    }

    const blobLocations = new Map<string, { path: string; size?: number }>();
    for (const entry of response.tree) {
      if (entry.type === "blob") {
        blobLocations.set(entry.sha, { path: entry.path, size: entry.size });
        if (!this.blobLocationCache.has(entry.sha)) {
          this.blobLocationCache.set(entry.sha, {
            path: entry.path,
            size: entry.size,
            commit: commitOid
          });
        }
      }
    }
    const result = { objects, rootEntries: response.tree, blobLocations };
    this.treeCache.set(oid, result);
    return result;
  }

  async fetchBlobViaRawOrApi(
    fs: OpfsPromises,
    gitDir: string,
    oid: string,
    location: { path: string; commit?: string; size?: number }
  ): Promise<"raw" | "api"> {
    if (location.commit) {
      const encodedPath = location.path
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      const rawUrl = `https://raw.githubusercontent.com/${this.owner}/${this.repo}/${location.commit}/${encodedPath}`;
      const response = await directFetch(
        this.config,
        rawUrl,
        {
          headers: this.token ? { Authorization: `Bearer ${this.token}` } : {},
          signal: this.signal
        },
        "GitHub Raw blob"
      );
      this.metrics.rawBlobRequests += 1;
      if (response.ok && response.body) {
        const lengthHeader = response.headers.get("content-length");
        const encoded = Boolean(response.headers.get("content-encoding"));
        const size =
          location.size ??
          (!encoded && lengthHeader !== null ? Number(lengthHeader) : undefined);
        if (Number.isFinite(size) && size !== undefined) {
          await writeLooseObjectFromStream(
            fs,
            gitDir,
            "blob",
            oid,
            size,
            response.body,
            { signal: this.signal }
          );
          return "raw";
        }
        if (!encoded) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          await writeLooseObject(fs, gitDir, "blob", oid, bytes);
          return "raw";
        }
      }
      await response.body?.cancel().catch(() => undefined);
    }

    const blob = await this.apiJson<any>(
      `${API_BASE}/repos/${this.owner}/${this.repo}/git/blobs/${oid}`,
      "GitHub Blob API fallback"
    );
    this.metrics.blobApiCalls += 1;
    if (blob.encoding !== "base64") throw new Error(`Blob ${oid} 编码不受支持。`);
    const bytes = Uint8Array.from(atob(String(blob.content).replace(/\n/g, "")), (char) =>
      char.charCodeAt(0)
    );
    await writeLooseObject(fs, gitDir, "blob", oid, bytes);
    return "api";
  }
}
