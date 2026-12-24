import git from "isomorphic-git";
import { createSHA1, sha1 } from "hash-wasm";
import type { OpfsPromises } from "./opfs-fs";
import type { ProgressUpdate } from "./types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type GitObjectType = "blob" | "tree" | "commit" | "tag";

export interface RawGitObject {
  type: GitObjectType;
  content: Uint8Array;
}

export interface TreeEntry {
  mode: string;
  name: string;
  oid: string;
  type: "blob" | "tree" | "commit";
}

export function objectHeader(type: GitObjectType, size: number): Uint8Array {
  return encoder.encode(`${type} ${size}\0`);
}

export async function gitObjectSha(
  type: GitObjectType,
  content: Uint8Array
): Promise<string> {
  const header = objectHeader(type, content.byteLength);
  const combined = new Uint8Array(header.byteLength + content.byteLength);
  combined.set(header);
  combined.set(content, header.byteLength);
  return sha1(combined);
}

export async function tryReadGitObject(
  fs: OpfsPromises,
  dir: string,
  oid: string,
  cache: Record<string, unknown> = {}
): Promise<RawGitObject | null> {
  try {
    const result = await git.readObject({
      fs,
      dir,
      oid,
      format: "content",
      cache
    });
    const rawObject = result.object as unknown;
    const content =
      rawObject instanceof Uint8Array
        ? rawObject
        : new Uint8Array(rawObject as ArrayBuffer);
    if (result.type !== "blob" && result.type !== "tree" && result.type !== "commit" && result.type !== "tag") {
      throw new Error(`不支持的 Git 对象类型：${result.type}`);
    }
    return { type: result.type, content };
  } catch (error) {
    const text = `${(error as { code?: string })?.code || ""} ${(error as Error)?.message || ""}`;
    if (
      (error as { code?: string })?.code === "ENOENT" ||
      (error as { name?: string })?.name === "NotFoundError" ||
      /could not find|not found|ENOENT/i.test(text)
    ) {
      return null;
    }
    throw error;
  }
}

export async function readVerifiedGitObject(
  fs: OpfsPromises,
  dir: string,
  oid: string,
  cache: Record<string, unknown> = {}
): Promise<RawGitObject> {
  const object = await tryReadGitObject(fs, dir, oid, cache);
  if (!object) throw new Error(`缺少 Git 对象 ${oid}。`);
  const actual = await gitObjectSha(object.type, object.content);
  if (actual !== oid) {
    throw new Error(`Git 对象校验失败：期望 ${oid}，实际 ${actual}。`);
  }
  return object;
}

export function parseCommit(content: Uint8Array): {
  tree: string;
  parents: string[];
} {
  const text = decoder.decode(content);
  const separator = text.indexOf("\n\n");
  const headerText = separator >= 0 ? text.slice(0, separator) : text;
  let tree = "";
  const parents: string[] = [];
  for (const line of headerText.split("\n")) {
    if (line.startsWith("tree ")) tree = line.slice(5).trim();
    else if (line.startsWith("parent ")) parents.push(line.slice(7).trim());
  }
  if (!/^[a-f0-9]{40}$/.test(tree)) {
    throw new Error("commit 对象缺少有效 tree 指针。");
  }
  return { tree, parents };
}

export function parseTag(content: Uint8Array): {
  object: string;
  type: GitObjectType;
} {
  const text = decoder.decode(content);
  let object = "";
  let type = "";
  for (const line of text.split("\n\n", 1)[0].split("\n")) {
    if (line.startsWith("object ")) object = line.slice(7).trim();
    else if (line.startsWith("type ")) type = line.slice(5).trim();
  }
  if (!/^[a-f0-9]{40}$/.test(object) || !["blob", "tree", "commit", "tag"].includes(type)) {
    throw new Error("tag 对象头不完整。");
  }
  return { object, type: type as GitObjectType };
}

export function parseTree(content: Uint8Array): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let offset = 0;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    const nul = content.indexOf(0, space + 1);
    if (space < 0 || nul < 0 || nul + 21 > content.length) {
      throw new Error("tree 对象格式损坏。");
    }
    const mode = decoder.decode(content.subarray(offset, space));
    const name = decoder.decode(content.subarray(space + 1, nul));
    const oid = [...content.subarray(nul + 1, nul + 21)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    const type =
      mode === "40000" || mode === "040000"
        ? "tree"
        : mode === "160000"
          ? "commit"
          : "blob";
    entries.push({ mode, name, oid, type });
    offset = nul + 21;
  }
  return entries;
}

export async function writeLooseObject(
  fs: OpfsPromises,
  gitDir: string,
  type: GitObjectType,
  oid: string,
  content: Uint8Array
): Promise<void> {
  const objectPath = `${gitDir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
  try {
    await fs.stat(objectPath);
    return;
  } catch {
    // Missing object: write it.
  }
  const actual = await gitObjectSha(type, content);
  if (actual !== oid) {
    throw new Error(`拒绝写入错误对象：期望 ${oid}，实际 ${actual}。`);
  }
  const header = objectHeader(type, content.byteLength);
  const payload = new Blob([header as BlobPart, content as BlobPart]);
  const compressed = payload.stream().pipeThrough(new CompressionStream("deflate"));
  const writable = await fs.openWritable(objectPath);
  await compressed.pipeTo(writable);
}

function prefixedStream(
  header: Uint8Array,
  stream: ReadableStream<Uint8Array>
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let sentHeader = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentHeader) {
        sentHeader = true;
        controller.enqueue(header);
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    }
  });
}

export async function writeLooseObjectFromStream(
  fs: OpfsPromises,
  gitDir: string,
  type: GitObjectType,
  expectedOid: string,
  expectedSize: number,
  stream: ReadableStream<Uint8Array>,
  options: {
    signal?: AbortSignal;
    onBytes?: (bytes: number) => void;
  } = {}
): Promise<void> {
  const objectPath = `${gitDir}/objects/${expectedOid.slice(0, 2)}/${expectedOid.slice(2)}`;
  const [hashBranch, writeBranch] = stream.tee();
  const hasher = await createSHA1();
  const header = objectHeader(type, expectedSize);
  hasher.init();
  hasher.update(header);

  const hashTask = (async () => {
    const reader = hashBranch.getReader();
    let total = 0;
    try {
      while (true) {
        if (options.signal?.aborted) {
          throw new DOMException("任务已取消。", "AbortError");
        }
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        hasher.update(value);
        options.onBytes?.(value.byteLength);
      }
    } finally {
      reader.releaseLock();
    }
    if (total !== expectedSize) {
      throw new Error(`对象长度不匹配：期望 ${expectedSize}，实际 ${total}。`);
    }
    return hasher.digest("hex");
  })();

  const writeTask = (async () => {
    const combined = prefixedStream(header, writeBranch);
    const compressed = combined.pipeThrough(
      new CompressionStream("deflate") as any
    );
    const writable = await fs.openWritable(objectPath);
    await compressed.pipeTo(writable);
  })();

  try {
    const [actual] = await Promise.all([hashTask, writeTask]);
    if (actual !== expectedOid) {
      await fs.unlink(objectPath).catch(() => undefined);
      throw new Error(`对象校验失败：期望 ${expectedOid}，实际 ${actual}。`);
    }
  } catch (error) {
    await fs.unlink(objectPath).catch(() => undefined);
    throw error;
  }
}

export interface RepositoryValidation {
  refs: number;
  commits: number;
  trees: number;
  blobs: number;
  tags: number;
  bytesVerified: number;
  reachable: Set<string>;
}

export async function validateRepositoryObjects(
  fs: OpfsPromises,
  dir: string,
  refs: Array<{ ref: string; oid: string }>,
  options: {
    signal?: AbortSignal;
    onProgress?: (update: ProgressUpdate) => void;
  } = {}
): Promise<RepositoryValidation> {
  const commits = new Set<string>();
  const trees = new Set<string>();
  const blobs = new Set<string>();
  const tags = new Set<string>();
  const commitQueue: string[] = [];
  const treeQueue: string[] = [];
  const gitCache: Record<string, unknown> = {};
  let bytesVerified = 0;

  async function read(oid: string, context: string): Promise<RawGitObject> {
    if (options.signal?.aborted) {
      throw new DOMException("任务已取消。", "AbortError");
    }
    const object = await tryReadGitObject(fs, dir, oid, gitCache);
    if (!object) throw new Error(`${context} 缺少 Git 对象 ${oid}。`);
    const actual = await gitObjectSha(object.type, object.content);
    if (actual !== oid) {
      throw new Error(`${context} 对象损坏：期望 ${oid}，实际 ${actual}。`);
    }
    bytesVerified += object.content.byteLength;
    return object;
  }

  for (const ref of refs) {
    let oid = ref.oid;
    while (true) {
      const object = await read(oid, ref.ref);
      if (object.type !== "tag") break;
      if (!tags.has(oid)) tags.add(oid);
      oid = parseTag(object.content).object;
    }
    const object = await read(oid, ref.ref);
    if (object.type === "commit") {
      if (!commits.has(oid)) commitQueue.push(oid);
    } else if (object.type === "tree") {
      if (!trees.has(oid)) treeQueue.push(oid);
    } else if (object.type === "blob") {
      blobs.add(oid);
    } else {
      throw new Error(`${ref.ref} 指向不支持的对象类型 ${object.type}。`);
    }
  }

  while (commitQueue.length || treeQueue.length) {
    if (options.signal?.aborted) {
      throw new DOMException("任务已取消。", "AbortError");
    }
    while (commitQueue.length) {
      const oid = commitQueue.shift()!;
      if (commits.has(oid)) continue;
      commits.add(oid);
      const object = await read(oid, "commit 图");
      if (object.type !== "commit") throw new Error(`对象 ${oid} 应为 commit。`);
      const parsed = parseCommit(object.content);
      if (!trees.has(parsed.tree)) treeQueue.push(parsed.tree);
      for (const parent of parsed.parents) {
        if (!commits.has(parent)) commitQueue.push(parent);
      }
    }
    while (treeQueue.length) {
      const oid = treeQueue.shift()!;
      if (trees.has(oid)) continue;
      trees.add(oid);
      const object = await read(oid, "tree 图");
      if (object.type !== "tree") throw new Error(`对象 ${oid} 应为 tree。`);
      for (const entry of parseTree(object.content)) {
        if (entry.type === "commit") continue;
        if (entry.type === "tree") {
          if (!trees.has(entry.oid)) treeQueue.push(entry.oid);
        } else {
          blobs.add(entry.oid);
        }
      }
    }
    options.onProgress?.({
      percent: Math.min(
        85,
        10 + Math.round(((commits.size + trees.size) % 1000) / 12)
      ),
      message: `验证 Git 图：${commits.size} commits · ${trees.size} trees · ${blobs.size} blobs`
    });
  }

  const blobList = [...blobs];
  for (let index = 0; index < blobList.length; index += 1) {
    const oid = blobList[index];
    const object = await read(oid, "blob 图");
    if (object.type !== "blob") throw new Error(`对象 ${oid} 应为 blob。`);
    if (index % 25 === 0 || index === blobList.length - 1) {
      options.onProgress?.({
        percent: 85 + Math.round(((index + 1) / Math.max(blobList.length, 1)) * 12),
        message: `验证 blob 完整性：${index + 1}/${blobList.length}`
      });
    }
  }

  const reachable = new Set<string>([
    ...commits,
    ...trees,
    ...blobs,
    ...tags
  ]);
  return {
    refs: refs.length,
    commits: commits.size,
    trees: trees.size,
    blobs: blobs.size,
    tags: tags.size,
    bytesVerified,
    reachable
  };
}
