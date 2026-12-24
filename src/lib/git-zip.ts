import { AsyncUnzipInflate, Unzip, UnzipPassThrough, type UnzipFile } from "fflate";
import { createSHA1 } from "hash-wasm";
import {
  objectHeader,
  writeLooseObject
} from "./git-objects";
import type { OpfsPromises } from "./opfs-fs";
import type { ProgressUpdate } from "./types";

export interface CodeloadIngestResult {
  files: number;
  uniqueBlobs: number;
  matchedExisting: number;
  addedObjects: number;
  bytesRead: number;
}

interface IngestOptions {
  file: File;
  fs: OpfsPromises;
  gitDir: string;
  tempDir: string;
  signal?: AbortSignal;
  onProgress?: (update: ProgressUpdate) => void;
}

function stripTopDirectory(name: string): string {
  const normalized = name
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((segment) => segment === "..")) {
    throw new Error("ZIP 包含不安全路径。");
  }
  return segments.slice(1).join("/");
}

async function exists(fs: OpfsPromises, path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function hashTempFile(
  fs: OpfsPromises,
  path: string,
  size: number,
  signal?: AbortSignal
): Promise<string> {
  const hasher = await createSHA1();
  hasher.init();
  hasher.update(objectHeader("blob", size));
  const reader = (await fs.getFile(path)).stream().getReader();
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException("任务已取消。", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength) hasher.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return hasher.digest("hex");
}

export async function ingestCodeloadZip(
  options: IngestOptions
): Promise<CodeloadIngestResult> {
  await options.fs.mkdir(options.tempDir);
  let fileCounter = 0;
  let files = 0;
  let matchedExisting = 0;
  let addedObjects = 0;
  let pendingFailure: unknown = null;
  let inputBytesRead = 0;
  const seenBlobs = new Set<string>();
  const tasks: Array<Promise<void>> = [];

  const startEntry = (zipFile: UnzipFile, relative: string): Promise<void> => {
    const index = fileCounter++;
    const tempPath = `${options.tempDir}/entry-${index}.bin`;
    const targetSize = zipFile.originalSize;
    const writerPromise = options.fs.openWritable(tempPath).then((stream) => ({
      stream,
      writer: stream.getWriter()
    }));
    const hasherPromise =
      targetSize !== undefined
        ? createSHA1().then((hasher) => {
            hasher.init();
            hasher.update(objectHeader("blob", targetSize));
            return hasher;
          })
        : null;
    let total = 0;
    let writerReady: { writer: WritableStreamDefaultWriter<Uint8Array> } | null = null;
    let writeChain = Promise.resolve();
    let resolveDone!: () => void;
    let rejectDone!: (reason: unknown) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    zipFile.ondata = (error, data, final) => {
      writeChain = writeChain
        .then(async () => {
          if (options.signal?.aborted) {
            throw new DOMException("任务已取消。", "AbortError");
          }
          if (error) throw error;
          if (!writerReady) {
            const opened = await writerPromise;
            writerReady = { writer: opened.writer };
          }
          if (data?.byteLength) {
            total += data.byteLength;
            await writerReady.writer.write(data);
            if (hasherPromise) (await hasherPromise).update(data);
          }
          if (final) {
            if (writerReady) await writerReady.writer.close();
            else await writerPromise.then((opened) => opened.writer.close());
            resolveDone();
          }
        })
        .catch((reason) => rejectDone(reason));
    };
    zipFile.start();

    return done
      .then(async () => {
        await writeChain;
        if (options.signal?.aborted) {
          throw new DOMException("任务已取消。", "AbortError");
        }
        const oid = hasherPromise
          ? (await hasherPromise).digest("hex")
          : await hashTempFile(options.fs, tempPath, total, options.signal);
        const isNewBlob = !seenBlobs.has(oid);
        seenBlobs.add(oid);
        const objectPath = `${options.gitDir}/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
        if (await exists(options.fs, objectPath)) {
          matchedExisting += 1;
        } else {
          const tempFile = await options.fs.getFile(tempPath);
          const combined = new Blob([
            objectHeader("blob", tempFile.size) as BlobPart,
            tempFile
          ]);
          const writable = await options.fs.openWritable(objectPath);
          await combined
            .stream()
            .pipeThrough(new CompressionStream("deflate"))
            .pipeTo(writable);
          addedObjects += 1;
        }
        files += 1;
        if (options.signal?.aborted) {
          throw new DOMException("任务已取消。", "AbortError");
        }
        await options.fs.rm(tempPath, { force: true });
        options.onProgress?.({
          percent: Math.min(
            25,
            Math.round((inputBytesRead / Math.max(options.file.size, 1)) * 25)
          ),
          message: `本地 ZIP 去重：${isNewBlob ? "新 Blob" : "重复 Blob"} ${oid.slice(0, 10)}`
        });
      })
      .catch(async (error) => {
        await options.fs.rm(tempPath, { force: true }).catch(() => undefined);
        throw error;
      });
  };

  const unzipper = new Unzip();
  unzipper.register(AsyncUnzipInflate);
  unzipper.register(UnzipPassThrough);
  unzipper.onfile = (zipFile) => {
    if (pendingFailure) return;
    const rawName = zipFile.name;
    const isDirectory = rawName.endsWith("/");
    const relative = isDirectory ? "" : stripTopDirectory(rawName);
    if (isDirectory || !relative) {
      zipFile.ondata = () => undefined;
      zipFile.start();
      return;
    }
    const task = startEntry(zipFile, relative).catch((error) => {
      pendingFailure = error;
      throw error;
    });
    tasks.push(task);
  };

  const reader = options.file.stream().getReader();
  let bytesRead = 0;
  try {
    while (true) {
      if (options.signal?.aborted) {
        throw new DOMException("任务已取消。", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      inputBytesRead = bytesRead;
      unzipper.push(value, false);
      if (pendingFailure) throw pendingFailure;
      options.onProgress?.({
        percent: Math.min(25, Math.round((bytesRead / Math.max(options.file.size, 1)) * 25)),
        message: `读取 GitHub ZIP 并本地去重 · ${Math.round((bytesRead / Math.max(options.file.size, 1)) * 100)}%`
      });
    }
    unzipper.push(new Uint8Array(), true);
  } finally {
    reader.releaseLock();
  }
  await Promise.all(tasks);
  if (pendingFailure) throw pendingFailure;

  options.onProgress?.({
    percent: 100,
    message: `ZIP 去重完成：${files} 个文件，${seenBlobs.size} 个唯一 Blob，新增 ${addedObjects} 个。`,
    kind: "success"
  });
  return {
    files,
    uniqueBlobs: seenBlobs.size,
    matchedExisting,
    addedObjects,
    bytesRead
  };
}
