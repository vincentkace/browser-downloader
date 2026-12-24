import git from "isomorphic-git";
import { Zip, ZipDeflate } from "fflate";
import { ingestCodeloadZip } from "./git-zip";
import { GitHubClient } from "./github";
import {
  gitObjectSha,
  parseCommit,
  parseTag,
  parseTree,
  tryReadGitObject,
  validateRepositoryObjects,
  writeLooseObject,
  type GitObjectType,
  type RawGitObject,
  type RepositoryValidation
} from "./git-objects";
import { parseGitUrl } from "./git-url";
import {
  getNetfetchOpfsRoot,
  OpfsFs,
  type OpfsPromises
} from "./opfs-fs";
import {
  extractSoftwareHeritageTar,
  type TarExtractResult
} from "./tar-reader";
import {
  findLatestSwhSnapshot,
  prepareVaultArchive,
  triggerCodeloadDownload
} from "./swh";
import type {
  GitCloneResult,
  ProgressUpdate,
  TransportConfig
} from "./types";

export interface SwhArchiveInfo {
  swhid: string;
  fetchUrl: string;
  suggestedName: string;
}

export interface GitSyncSession {
  id: string;
  taskRoot: string;
  dir: string;
  gitDir: string;
  tempDir: string;
  owner: string;
  repo: string;
  remoteUrl: string;
  origin: string;
  repoName: string;
  label: string;
  defaultBranch: string;
  checkoutBranch: string;
  heads: Array<{ ref: string; oid: string }>;
  tags: Array<{ ref: string; oid: string; type: string }>;
  codeloadUrl: string;
  codeloadSuggestedName: string;
  swh: SwhArchiveInfo | null;
  swhWarning: string | null;
  swhImported: boolean;
  codeloadImported: boolean;
  nativeDownloadBytes: number;
  nativeBytesEstimated: boolean;
  fs: OpfsFs;
  fsPromises: OpfsPromises;
  client: GitHubClient;
  config: TransportConfig;
  token?: string;
  gitCache: Record<string, unknown>;
  startedAt: number;
  codeloadStats?: {
    zipBytes: number;
    files: number;
    uniqueBlobs: number;
    matchedExisting: number;
    addedObjects: number;
  };
  swhStats?: TarExtractResult & { archiveBytes: number };
}

export interface GitPrepareOptions {
  url: string;
  branch?: string;
  token?: string;
  useSwh?: boolean;
  config: TransportConfig;
  signal?: AbortSignal;
  onProgress?: (update: ProgressUpdate) => void;
}

export interface GitPrepareResult {
  session: GitSyncSession;
  swhArchive: SwhArchiveInfo | null;
  requiresSwhFile: boolean;
}

interface FileWriteOptions {
  signal?: AbortSignal;
  onProgress?: (update: ProgressUpdate) => void;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("任务已取消。", "AbortError");
  }
}

function emit(
  callback: ((update: ProgressUpdate) => void) | undefined,
  update: ProgressUpdate
): void {
  callback?.(update);
}

function branchNameFromRef(ref: string, prefix: string): string {
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

function nonBareConfig(session: GitSyncSession): string {
  return `[core]
\trepositoryformatversion = 0
\tfilemode = false
\tbare = false
\tlogallrefupdates = true
[remote "origin"]
\turl = https://github.com/${session.owner}/${session.repo}.git
\tfetch = +refs/heads/*:refs/remotes/origin/*
`;
}

function archiveNameFor(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "repository";
}

export async function prepareGitTask(
  options: GitPrepareOptions
): Promise<GitPrepareResult> {
  const parsed = parseGitUrl(options.url);
  if (parsed.host !== "github.com" || parsed.segments.length !== 2) {
    throw new Error("MVP 当前支持 https://github.com/owner/repo.git 形式的仓库地址。");
  }
  const owner = parsed.segments[0];
  const repo = parsed.repoName;
  const taskId = crypto.randomUUID();
  const taskRoot = `/repos/${taskId}`;
  const dir = `${taskRoot}/work`;
  const gitDir = `${dir}/.git`;
  const tempDir = `${dir}/.netfetch-tmp`;
  const rootHandle = await getNetfetchOpfsRoot(true);
  const fs = new OpfsFs(rootHandle);
  const fsPromises = fs.promises;
  const client = new GitHubClient(
    owner,
    repo,
    options.config,
    options.token,
    options.signal
  );

  emit(options.onProgress, {
    percent: 2,
    message: "正在读取 GitHub 最新分支、Tag 与默认分支…"
  });
  const [repository, refs] = await Promise.all([
    client.getRepository(),
    client.getRefs()
  ]);
  throwIfAborted(options.signal);
  if (repository.private) {
    throw new Error("MVP 暂不承诺支持私有仓库：精确原始提交元数据需要公开 commit 页面。");
  }
  if (!refs.heads.length) throw new Error("仓库没有任何分支。");
  const headNames = new Set(
    refs.heads.map((item) => branchNameFromRef(item.ref, "refs/heads/"))
  );
  const requestedBranch = options.branch?.trim() || repository.default_branch;
  const selectedHead = refs.heads.find(
    (item) => branchNameFromRef(item.ref, "refs/heads/") === requestedBranch
  );
  if (!headNames.has(requestedBranch) || !selectedHead) {
    throw new Error(`目标分支 ${requestedBranch} 不存在于 GitHub 最新 refs 中。`);
  }

  let swh: SwhArchiveInfo | null = null;
  let swhWarning: string | null = null;
  if (options.useSwh !== false) {
    try {
      emit(options.onProgress, {
        percent: 5,
        message: "正在查询 Software Heritage 最新归档快照…"
      });
      const snapshot = await findLatestSwhSnapshot(owner, repo, options.config);
      if (snapshot) {
        const vault = await prepareVaultArchive(snapshot.swhid, options.config, {
          signal: options.signal,
          onProgress: options.onProgress
        });
        swh = {
          swhid: snapshot.swhid,
          fetchUrl: vault.fetchUrl,
          suggestedName: vault.suggestedName
        };
      } else {
        swhWarning = "Software Heritage 尚未归档此仓库，将使用 REST + Raw + codeload 增量路径。";
      }
    } catch (error) {
      if ((error as { name?: string })?.name === "AbortError") throw error;
      swhWarning = `Software Heritage 不可用：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  const codeloadUrl = `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${encodeURIComponent(requestedBranch)}`;
  const codeloadSuggestedName = `${repo}-${requestedBranch.replace(/[^A-Za-z0-9._-]+/g, "-")}.zip`;
  const safeLabel = archiveNameFor(repo);
  const session: GitSyncSession = {
    id: taskId,
    taskRoot,
    dir,
    gitDir,
    tempDir,
    owner,
    repo,
    remoteUrl: parsed.url,
    origin: parsed.origin,
    repoName: repo,
    label: safeLabel,
    defaultBranch: repository.default_branch,
    checkoutBranch: requestedBranch,
    heads: [selectedHead],
    tags: refs.tags,
    codeloadUrl,
    codeloadSuggestedName,
    swh,
    swhWarning,
    swhImported: false,
    codeloadImported: false,
    nativeDownloadBytes: 0,
    nativeBytesEstimated: false,
    fs,
    fsPromises,
    client,
    config: options.config,
    token: options.token,
    gitCache: {},
    startedAt: performance.now()
  };

  emit(options.onProgress, {
    percent: swh ? 20 : 8,
    message: swh
      ? `已取得 SWH 归档地址；目标：分支 ${requestedBranch} + ${refs.tags.length} 个 Tag。`
      : swhWarning || `已取得 GitHub refs：仅保留分支 ${requestedBranch} 和 ${refs.tags.length} 个 Tag。`,
    kind: swh ? "success" : "warning"
  });
  return {
    session,
    swhArchive: swh,
    requiresSwhFile: Boolean(swh)
  };
}

export function triggerSwhDownload(session: GitSyncSession): void {
  if (!session.swh) throw new Error("当前任务没有可用的 Software Heritage 归档。");
  triggerCodeloadDownload(session.swh.fetchUrl, session.swh.suggestedName);
}

export function triggerGitHubZipDownload(session: GitSyncSession): void {
  triggerCodeloadDownload(session.codeloadUrl, session.codeloadSuggestedName);
}

export async function importSwhArchive(
  session: GitSyncSession,
  file: File,
  options: FileWriteOptions = {}
): Promise<TarExtractResult> {
  emit(options.onProgress, {
    percent: 0,
    message: `开始流式导入 SWH 归档：${file.name}（${Math.round(file.size / 1024)} KB）`
  });
  const result = await extractSoftwareHeritageTar({
    file,
    fs: session.fsPromises,
    virtualGitDir: session.gitDir,
    signal: options.signal,
    onProgress: options.onProgress
  });
  session.swhImported = true;
  session.nativeDownloadBytes += file.size;
  session.nativeBytesEstimated = false;
  session.swhStats = { ...result, archiveBytes: file.size };
  return result;
}

export async function importCodeloadArchive(
  session: GitSyncSession,
  file: File,
  options: FileWriteOptions = {}
): Promise<GitSyncSession["codeloadStats"]> {
  emit(options.onProgress, {
    percent: 0,
    message: `开始读取 GitHub 源码 ZIP：${file.name}`
  });
  const result = await ingestCodeloadZip({
    file,
    fs: session.fsPromises,
    gitDir: session.gitDir,
    tempDir: session.tempDir,
    signal: options.signal,
    onProgress: options.onProgress
  });
  await session.fsPromises.rm(session.tempDir, { recursive: true, force: true });
  session.codeloadImported = true;
  session.nativeDownloadBytes += file.size;
  session.nativeBytesEstimated = false;
  session.codeloadStats = {
    zipBytes: file.size,
    ...result
  };
  return session.codeloadStats;
}

async function verifiedObject(
  session: GitSyncSession,
  oid: string
): Promise<RawGitObject | null> {
  const object = await tryReadGitObject(
    session.fsPromises,
    session.dir,
    oid,
    session.gitCache
  );
  if (!object) return null;
  const actual = await gitObjectSha(object.type, object.content);
  if (actual !== oid) {
    throw new Error(`本地对象损坏：期望 ${oid}，实际 ${actual}。`);
  }
  return object;
}

interface CompletionOptions {
  signal?: AbortSignal;
  onProgress?: (update: ProgressUpdate) => void;
}

async function ensureAllRefs(
  session: GitSyncSession,
  validationCache: Map<string, GitObjectType>,
  filled: Record<GitObjectType, number>,
  options: CompletionOptions
): Promise<void> {
  const traversed = new Set<string>();
  let traversedCount = 0;
  let lastProgress = 0;
  const { fsPromises, gitDir } = session;

  const progress = (message: string, extraPercent = 0) => {
    const now = performance.now();
    if (now - lastProgress < 120 && extraPercent === 0) return;
    lastProgress = now;
    emit(options.onProgress, {
      percent: Math.min(72, 20 + extraPercent),
      message
    });
  };

  const ensureAny = async (
    oid: string,
    typeHint: GitObjectType,
    location?: { commit?: string; path?: string }
  ): Promise<void> => {
    throwIfAborted(options.signal);
    let object = await verifiedObject(session, oid);
    if (!object) {
      if (typeHint === "tag") {
        const raw = await session.client.getTagRaw(oid);
        await writeLooseObject(fsPromises, gitDir, "tag", oid, raw);
        object = { type: "tag", content: raw };
        filled.tag += 1;
      } else if (typeHint === "tree") {
        const tree = await session.client.getTreeRecursive(oid, location?.commit || "");
        for (const [treeOid, content] of tree.objects) {
          try {
            if (await verifiedObject(session, treeOid)) continue;
          } catch {
            // Rewriting malformed local data would hide corruption; let validation fail.
          }
          await writeLooseObject(fsPromises, gitDir, "tree", treeOid, content);
          filled.tree += 1;
        }
        object = await verifiedObject(session, oid);
      } else if (typeHint === "blob") {
        const cached = session.client.blobLocationCache.get(oid);
        const path = location?.path || cached?.path || "";
        const commit = location?.commit || cached?.commit;
        await session.client.fetchBlobViaRawOrApi(fsPromises, gitDir, oid, {
          path,
          commit,
          size: cached?.size
        });
        object = await verifiedObject(session, oid);
        filled.blob += 1;
      } else {
        const raw = await session.client.getCommitRaw(oid);
        await writeLooseObject(fsPromises, gitDir, "commit", oid, raw);
        object = { type: "commit", content: raw };
        filled.commit += 1;
      }
    }
    if (!object) throw new Error(`无法补齐 Git 对象 ${oid}。`);
    validationCache.set(oid, object.type);
    if (object.type === "blob") return;
    if (traversed.has(oid)) return;
    traversed.add(oid);
    traversedCount += 1;
    progress(`补全 Git 图：已遍历 ${traversedCount} 个 commit/tree/tag`);

    if (object.type === "tag") {
      const tag = parseTag(object.content);
      await ensureAny(tag.object, tag.type);
      return;
    }
    if (object.type === "commit") {
      const commit = parseCommit(object.content);
      await ensureAny(commit.tree, "tree", { commit: oid });
      for (const parent of commit.parents) await ensureAny(parent, "commit");
      return;
    }
    if (object.type === "tree") {
      const prefix = location?.path || "";
      const commitOid = location?.commit;
      for (const entry of parseTree(object.content)) {
        const childPath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.type === "commit") continue;
        if (entry.type === "tree") {
          await ensureAny(entry.oid, "tree", {
            commit: commitOid,
            path: childPath
          });
        } else {
          await ensureAny(entry.oid, "blob", {
            commit: commitOid,
            path: childPath
          });
        }
      }
    }
  };

  const targets: Array<{ ref: string; oid: string; type: GitObjectType }> = [
    ...session.heads.map((item) => ({
      ref: item.ref,
      oid: item.oid,
      type: "commit" as const
    })),
    ...session.tags.map((item) => ({
      ref: item.ref,
      oid: item.oid,
      type: (item.type === "tag" ? "tag" : "commit") as GitObjectType
    }))
  ];
  for (let index = 0; index < targets.length; index += 1) {
    throwIfAborted(options.signal);
    const target = targets[index];
    progress(
      `增量补齐 ${index + 1}/${targets.length}：${target.ref}`,
      Math.round(((index + 1) / Math.max(targets.length, 1)) * 30)
    );
    await ensureAny(target.oid, target.type);
  }
}

async function writeRepositoryMetadata(
  session: GitSyncSession
): Promise<Array<{ ref: string; oid: string }>> {
  const { fsPromises, gitDir } = session;
  await fsPromises.mkdir(gitDir);
  await fsPromises.writeFile(`${gitDir}/config`, nonBareConfig(session));
  await fsPromises.writeFile(
    `${gitDir}/HEAD`,
    `ref: refs/heads/${session.checkoutBranch}\n`
  );
  await fsPromises.rm(`${gitDir}/packed-refs`, { force: true });
  await fsPromises.rm(`${gitDir}/refs/heads`, { recursive: true, force: true });
  await fsPromises.rm(`${gitDir}/refs/tags`, { recursive: true, force: true });
  const refs: Array<{ ref: string; oid: string }> = [];
  for (const item of session.heads) {
    await fsPromises.writeFile(`${gitDir}/${item.ref}`, `${item.oid}\n`);
    refs.push({ ref: item.ref, oid: item.oid });
  }
  for (const item of session.tags) {
    await fsPromises.writeFile(`${gitDir}/${item.ref}`, `${item.oid}\n`);
    refs.push({ ref: item.ref, oid: item.oid });
  }
  return refs;
}

async function repackReachableObjects(
  session: GitSyncSession,
  validation: RepositoryValidation,
  options: CompletionOptions
): Promise<boolean> {
  if (
    validation.reachable.size > 15_000 ||
    validation.bytesVerified > 64 * 1024 * 1024
  ) {
    return false;
  }
  emit(options.onProgress, {
    percent: 90,
    message: "正在移除 PR/不可达对象并重打包可达 Git 对象…"
  });
  const oids = [...validation.reachable];
  const packed = await (git as any).packObjects({
    fs: session.fsPromises,
    dir: session.dir,
    oids,
    write: true
  });
  const filepath = `.git/objects/pack/${packed.filename}`;
  await (git as any).indexPack({
    fs: session.fsPromises,
    dir: session.dir,
    filepath
  });

  const packDir = `${session.gitDir}/objects/pack`;
  const keep = new Set([
    packed.filename,
    packed.filename.replace(/\.pack$/, ".idx")
  ]);
  for (const name of await session.fsPromises.readdir(packDir).catch(() => [])) {
    if (keep.has(name) || name === "pack") continue;
    if (name.endsWith(".pack") || name.endsWith(".idx")) {
      await session.fsPromises.rm(`${packDir}/${name}`, { force: true });
    }
  }
  for (const name of await session.fsPromises.readdir(`${session.gitDir}/objects`)) {
    if (/^[0-9a-f]{2}$/.test(name)) {
      await session.fsPromises.rm(`${session.gitDir}/objects/${name}`, {
        recursive: true,
        force: true
      });
    }
  }
  return true;
}

export async function completeGitTask(
  session: GitSyncSession,
  options: CompletionOptions = {}
): Promise<GitCloneResult> {
  throwIfAborted(options.signal);
  emit(options.onProgress, {
    percent: 20,
    message: "重新确认 GitHub 最新 refs，准备增量补齐…"
  });
  const latestRefs = await session.client.getRefs();
  if (!latestRefs.heads.length) throw new Error("GitHub 仓库没有任何分支。");
  const selectedHead = latestRefs.heads.find(
    (item) =>
      branchNameFromRef(item.ref, "refs/heads/") === session.checkoutBranch
  );
  if (!selectedHead) {
    throw new Error(`检出分支 ${session.checkoutBranch} 已不存在于最新 refs 中。`);
  }
  session.heads = [selectedHead];
  session.tags = latestRefs.tags;

  const validationCache = new Map<string, GitObjectType>();
  const filled: Record<GitObjectType, number> = {
    commit: 0,
    tree: 0,
    blob: 0,
    tag: 0
  };
  await ensureAllRefs(session, validationCache, filled, options);
  throwIfAborted(options.signal);
  const refs = await writeRepositoryMetadata(session);

  emit(options.onProgress, {
    percent: 72,
    message: "开始逐对象重算 Git SHA，验证 refs、commit、tree 和 blob 完整性…"
  });
  let validation = await validateRepositoryObjects(
    session.fsPromises,
    session.dir,
    refs,
    {
      signal: options.signal,
      onProgress: options.onProgress
    }
  );
  const repacked = await repackReachableObjects(session, validation, options);
  if (repacked) {
    session.gitCache = {};
    emit(options.onProgress, {
      percent: 93,
      message: "重打包完成，复验最终 packfile 与可达对象…"
    });
    validation = await validateRepositoryObjects(
      session.fsPromises,
      session.dir,
      refs,
      {
        signal: options.signal,
        onProgress: options.onProgress
      }
    );
  }

  emit(options.onProgress, {
    percent: 96,
    message: `Checkout ${session.checkoutBranch} 到浏览器工作目录…`
  });
  await git.checkout({
    fs: session.fsPromises as any,
    dir: session.dir,
    ref: session.checkoutBranch,
    force: true,
    cache: session.gitCache
  });
  throwIfAborted(options.signal);

  const branches = session.heads.map((item) =>
    branchNameFromRef(item.ref, "refs/heads/")
  );
  const tags = session.tags.map((item) =>
    branchNameFromRef(item.ref, "refs/tags/")
  );
  const head = session.heads.find(
    (item) => branchNameFromRef(item.ref, "refs/heads/") === session.checkoutBranch
  );
  if (!head) throw new Error("无法解析检出分支 HEAD。");
  const elapsed = Math.max(0.1, (performance.now() - session.startedAt) / 1000);
  const source = session.swhImported ? "swh-hybrid" : "rest-hybrid";
  const sourceSummary = session.swhImported
    ? `SWH 基础对象 + GitHub 增量${filled.commit + filled.tree + filled.blob + filled.tag ? `（补 ${filled.commit + filled.tree + filled.blob + filled.tag} 个对象）` : "（无需补对象）"}`
    : `REST + Raw${session.codeloadImported ? " + codeload" : ""} 重建`;
  const metadataRequests = session.client.metrics.metadataRequests;
  emit(options.onProgress, {
    percent: 100,
    message: `完整仓库就绪：${branches.length} 分支、${tags.length} Tag、${validation.commits} commits，fsck 等价校验通过，用时 ${elapsed.toFixed(1)} 秒。`,
    kind: "success"
  });
  return {
    id: session.id,
    dir: session.dir,
    remoteUrl: session.remoteUrl,
    origin: session.origin,
    repoName: session.repoName,
    label: session.label,
    branch: session.checkoutBranch,
    branches,
    tags,
    headSha: head.oid,
    source,
    sourceSummary,
    apiCalls: session.client.metrics.apiCalls,
    metadataRequests,
    nativeDownloadBytes: session.nativeDownloadBytes,
    nativeBytesEstimated: session.nativeBytesEstimated
  };
}

async function listWorkFiles(
  fs: OpfsPromises,
  rootPath: string,
  relative = "",
  output: Array<{ absolute: string; relative: string }> = []
): Promise<Array<{ absolute: string; relative: string }>> {
  for (const name of await fs.readdir(rootPath)) {
    const absolute = `${rootPath}/${name}`;
    const rel = relative ? `${relative}/${name}` : name;
    const stat = await fs.stat(absolute);
    if (stat.isDirectory()) await listWorkFiles(fs, absolute, rel, output);
    else if (stat.isFile()) output.push({ absolute, relative: rel });
  }
  return output;
}

export async function exportRepositoryZip(
  result: GitCloneResult,
  fileHandle: any | null,
  options: {
    signal?: AbortSignal;
    onProgress?: (update: ProgressUpdate) => void;
  } = {}
): Promise<{ fileName: string; bytes: number }> {
  const rootHandle = await getNetfetchOpfsRoot(false);
  const fsPromises = new OpfsFs(rootHandle).promises;
  const files = await listWorkFiles(fsPromises, result.dir);
  if (!files.length) throw new Error("仓库工作目录为空，无法导出。");
  const executableModes = new Map<string, number>();
  await (git as any)
    .walk({
      fs: fsPromises,
      dir: result.dir,
      trees: [git.TREE({ ref: result.branch })],
      map: async (filepath: string, entries: any[]) => {
        if (entries.length === 1) {
          const entry = entries[0];
          if (entry && (await entry.type()) === "blob") {
            executableModes.set(filepath, Number.parseInt(await entry.mode(), 8));
          }
        }
        return null;
      }
    })
    .catch(() => undefined);

  let writable: any | null = fileHandle ? await fileHandle.createWritable() : null;
  const chunks: ArrayBuffer[] = [];
  let writeChain = Promise.resolve();
  let rejectZip: (reason?: unknown) => void = () => undefined;
  let resolveZip: () => void = () => undefined;
  const zipDone = new Promise<void>((resolve, reject) => {
    resolveZip = resolve;
    rejectZip = reject;
  });
  const zip = new Zip();
  zip.ondata = (error, chunk, final) => {
    if (error) {
      rejectZip(error);
      return;
    }
    if (chunk?.length) {
      if (writable) {
        writeChain = writeChain.then(() => writable.write(chunk));
        writeChain.catch(rejectZip);
      } else {
        chunks.push(chunk.slice().buffer as ArrayBuffer);
      }
    }
    if (final) resolveZip();
  };

  const top = result.label.replace(/[^\w.-]+/g, "-") || "repository";
  const fileName = `${top}-full-clone.zip`;
  let rawBytes = 0;
  try {
    for (let index = 0; index < files.length; index += 1) {
      throwIfAborted(options.signal);
      const item = files[index];
      const file = await fsPromises.getFile(item.absolute);
      rawBytes += file.size;
      const entry = new ZipDeflate(`${top}/${item.relative}`, { level: 1 });
      entry.os = 3;
      entry.attrs =
        ((executableModes.get(item.relative) || 0o100644) << 16) >>> 0;
      zip.add(entry);
      const reader = file.stream().getReader();
      try {
        while (true) {
          throwIfAborted(options.signal);
          const { done, value } = await reader.read();
          if (done) break;
          entry.push(value, false);
          await new Promise((resolve) => window.setTimeout(resolve, 0));
        }
        entry.push(new Uint8Array(), true);
      } finally {
        reader.releaseLock();
      }
      if (index % 20 === 0 || index === files.length - 1) {
        emit(options.onProgress, {
          percent: Math.round(((index + 1) / files.length) * 96),
          message: `流式打包工作区与 .git：${index + 1} / ${files.length} 个文件`
        });
      }
    }
    zip.end();
    await zipDone;
    await writeChain;
    if (writable) {
      await writable.close();
    } else {
      const blob = new Blob(chunks, { type: "application/zip" });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = fileName;
      anchor.style.display = "none";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    }
    emit(options.onProgress, {
      percent: 100,
      message: `已导出 ${fileName}，包含 .git、目标分支、全部 Tag 和完整历史。`,
      kind: "success"
    });
    return { fileName, bytes: rawBytes };
  } catch (error) {
    try {
      await writable?.abort();
    } catch {
      // Ignore abort cleanup failures.
    }
    throw error;
  }
}

export async function discardGitTask(session: GitSyncSession | null): Promise<void> {
  if (!session) return;
  await session.fsPromises.rm(session.taskRoot, {
    recursive: true,
    force: true
  }).catch(() => undefined);
}

export async function clearGitCache(): Promise<void> {
  const root = await getNetfetchOpfsRoot(true);
  await root.removeEntry("repos", { recursive: true }).catch(() => undefined);
}
