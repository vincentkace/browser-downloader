import type { OpfsPromises } from "./opfs-fs";
import type { ProgressUpdate } from "./types";

const decoder = new TextDecoder();

class StreamReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = new Uint8Array(0);
  private offset = 0;
  private done = false;
  consumed = 0;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  private available(): number {
    return this.buffer.byteLength - this.offset;
  }

  private compact(): void {
    if (this.offset === 0) return;
    this.buffer = this.buffer.slice(this.offset);
    this.offset = 0;
  }

  private async ensure(count: number): Promise<void> {
    if (this.available() >= count) return;
    this.compact();
    while (this.available() < count && !this.done) {
      const { value, done } = await this.reader.read();
      this.done = Boolean(done);
      if (value?.byteLength) {
        const merged = new Uint8Array(this.buffer.byteLength + value.byteLength);
        merged.set(this.buffer);
        merged.set(value, this.buffer.byteLength);
        this.buffer = merged;
      }
    }
    if (this.available() < count) {
      throw new Error("归档文件意外结束。");
    }
  }

  async readExact(count: number): Promise<Uint8Array> {
    await this.ensure(count);
    const result = this.buffer.slice(this.offset, this.offset + count);
    this.offset += count;
    this.consumed += count;
    return result;
  }

  async consumeExact(
    count: number,
    onChunk?: (chunk: Uint8Array) => Promise<void>
  ): Promise<void> {
    let remaining = count;
    while (remaining > 0) {
      if (this.available() === 0) await this.ensure(1);
      const take = Math.min(remaining, this.available());
      const chunk = this.buffer.subarray(this.offset, this.offset + take);
      if (onChunk) await onChunk(chunk);
      this.offset += take;
      this.consumed += take;
      remaining -= take;
    }
  }

  release(): void {
    this.reader.releaseLock();
  }
}

function decodeString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return decoder.decode(end >= 0 ? bytes.subarray(0, end) : bytes);
}

function parseOctal(bytes: Uint8Array): number {
  if (bytes[0] & 0x80) {
    let value = 0;
    for (let index = 1; index < bytes.length; index += 1) {
      value = value * 256 + bytes[index];
    }
    return value;
  }
  const text = decodeString(bytes).trim();
  if (!text) return 0;
  const parsed = Number.parseInt(text, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parsePax(data: Uint8Array): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    let space = offset;
    while (space < data.length && data[space] !== 0x20) space += 1;
    const length = Number.parseInt(decoder.decode(data.subarray(offset, space)), 10);
    if (!Number.isFinite(length) || length <= 0 || offset + length > data.length) break;
    const record = decoder.decode(data.subarray(space + 1, offset + length - 1));
    const equals = record.indexOf("=");
    if (equals > 0) result[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return result;
}

function isZeroBlock(block: Uint8Array): boolean {
  for (const byte of block) if (byte !== 0) return false;
  return true;
}

function normalizeArchivePath(path: string): string {
  return path
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

function stripArchiveRoot(path: string): string {
  const segments = normalizeArchivePath(path).split("/").filter(Boolean);
  if (segments.some((segment) => segment === "..")) {
    throw new Error("归档包含不安全路径。");
  }
  return segments.slice(1).join("/");
}

export function shouldKeepGitBarePath(relativePath: string): boolean {
  return (
    relativePath === "HEAD" ||
    relativePath === "config" ||
    relativePath === "packed-refs" ||
    relativePath.startsWith("objects/") ||
    relativePath.startsWith("refs/heads/") ||
    relativePath.startsWith("refs/tags/")
  );
}

export interface TarExtractResult {
  entries: number;
  filesWritten: number;
  skippedEntries: number;
  bytesRead: number;
}

interface ExtractOptions {
  file: File;
  fs: OpfsPromises;
  virtualGitDir: string;
  signal?: AbortSignal;
  onProgress?: (update: ProgressUpdate) => void;
}

export async function extractSoftwareHeritageTar(
  options: ExtractOptions
): Promise<TarExtractResult> {
  const reader = new StreamReader(options.file.stream());
  let paxPath: string | null = null;
  let gnuLongName: string | null = null;
  let entries = 0;
  let filesWritten = 0;
  let skippedEntries = 0;
  let lastProgressAt = 0;

  try {
    while (true) {
      if (options.signal?.aborted) {
        throw new DOMException("任务已取消。", "AbortError");
      }
      const header = await reader.readExact(512);
      if (isZeroBlock(header)) break;
      entries += 1;

      const name = decodeString(header.subarray(0, 100));
      const prefix = decodeString(header.subarray(345, 500));
      const size = parseOctal(header.subarray(124, 136));
      const type = String.fromCharCode(header[156] || 0x30);
      const headerPath = prefix ? `${prefix}/${name}` : name;
      const padding = (512 - (size % 512)) % 512;

      if (type === "x" || type === "g") {
        const data = await reader.readExact(size);
        if (type === "x") {
          const attributes = parsePax(data);
          if (attributes.path) paxPath = attributes.path;
        }
        await reader.consumeExact(padding);
        continue;
      }
      if (type === "L") {
        const data = await reader.readExact(size);
        gnuLongName = decodeString(data).replace(/\0+$/g, "");
        await reader.consumeExact(padding);
        continue;
      }

      const fullPath = gnuLongName || paxPath || headerPath;
      paxPath = null;
      gnuLongName = null;
      const relative = stripArchiveRoot(fullPath);
      const keep = relative && shouldKeepGitBarePath(relative);
      const target = keep ? `${options.virtualGitDir}/${relative}` : "";

      if (type === "5") {
        if (keep) await options.fs.mkdir(target);
        else skippedEntries += 1;
        await reader.consumeExact(padding);
        continue;
      }

      if (type === "0" || type === "\0") {
        if (keep) {
          const writable = await options.fs.openWritable(target);
          const writer = writable.getWriter();
          try {
            await reader.consumeExact(size, async (chunk) => {
              if (options.signal?.aborted) {
                throw new DOMException("任务已取消。", "AbortError");
              }
              await writer.write(chunk);
            });
            await writer.close();
          } catch (error) {
            await writer.abort(error).catch(() => undefined);
            throw error;
          }
          filesWritten += 1;
        } else {
          skippedEntries += 1;
          await reader.consumeExact(size);
        }
        await reader.consumeExact(padding);
      } else {
        skippedEntries += 1;
        await reader.consumeExact(size + padding);
      }

      const now = performance.now();
      if (now - lastProgressAt > 160 || entries % 250 === 0) {
        lastProgressAt = now;
        options.onProgress?.({
          percent: Math.min(98, Math.round((reader.consumed / options.file.size) * 100)),
          message: `流式解包 SWH 归档 · 已处理 ${entries} 项，写入 ${filesWritten} 个 Git 文件`
        });
      }
    }
  } finally {
    reader.release();
  }

  options.onProgress?.({
    percent: 100,
    message: `SWH 归档已导入 OPFS：${filesWritten} 个 Git 文件，跳过 ${skippedEntries} 个非 heads/tags 项。`,
    kind: "success"
  });
  return {
    entries,
    filesWritten,
    skippedEntries,
    bytesRead: reader.consumed
  };
}
