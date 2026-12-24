function fsError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function statResult(type: "file" | "directory", size = 0) {
  const mtimeMs = Date.now();
  return {
    type,
    size,
    mode: type === "directory" ? 0o040755 : 0o100644,
    mtimeMs,
    ctimeMs: mtimeMs,
    isFile: () => type === "file",
    isDirectory: () => type === "directory",
    isSymbolicLink: () => false
  };
}

function normalizePath(input: string): string[] {
  const segments = String(input || "")
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment && segment !== ".");
  if (segments.some((segment) => segment === ".." || segment.includes("\0"))) {
    throw fsError("EINVAL", `非法路径：${input}`);
  }
  return segments;
}

export class OpfsPromises {
  constructor(private readonly root: FileSystemDirectoryHandle) {}

  private async getDirectory(
    segments: string[],
    create: boolean
  ): Promise<FileSystemDirectoryHandle> {
    let current = this.root;
    for (const segment of segments) {
      try {
        current = await current.getDirectoryHandle(segment, { create });
      } catch (error) {
        if ((error as { name?: string })?.name === "TypeMismatchError") {
          throw fsError("ENOTDIR", `不是目录：${segments.join("/")}`);
        }
        throw fsError("ENOENT", `目录不存在：${segments.join("/")}`);
      }
    }
    return current;
  }

  private async resolveParent(
    path: string,
    create: boolean
  ): Promise<{ parent: FileSystemDirectoryHandle; name: string }> {
    const segments = normalizePath(path);
    if (!segments.length) throw fsError("EISDIR", "不能对根目录执行文件操作。");
    const name = segments.pop()!;
    return {
      parent: await this.getDirectory(segments, create),
      name
    };
  }

  async readFile(
    path: string,
    options?: string | { encoding?: string | null }
  ): Promise<Uint8Array | string> {
    const segments = normalizePath(path);
    if (!segments.length) throw fsError("EISDIR", "根目录不是文件。");
    const name = segments.pop()!;
    const parent = await this.getDirectory(segments, false);
    let handle: FileSystemFileHandle;
    try {
      handle = await parent.getFileHandle(name);
    } catch (error) {
      if ((error as { name?: string })?.name === "TypeMismatchError") {
        throw fsError("EISDIR", `目标是目录：${path}`);
      }
      throw fsError("ENOENT", `文件不存在：${path}`);
    }
    const file = await handle.getFile();
    const encoding =
      typeof options === "string" ? options : options?.encoding || null;
    if (encoding) return file.text();
    return new Uint8Array(await file.arrayBuffer());
  }

  async writeFile(
    path: string,
    data: string | ArrayBuffer | ArrayBufferView | Blob
  ): Promise<void> {
    const { parent, name } = await this.resolveParent(path, true);
    const handle = await parent.getFileHandle(name, { create: true });
    const writable = await handle.createWritable({ keepExistingData: false });
    try {
      if (typeof data === "string") await writable.write(data);
      else if (data instanceof Blob) await data.stream().pipeTo(writable);
      else if (data instanceof ArrayBuffer) await writable.write(new Uint8Array(data));
      else await writable.write(data as any);
      if (!(data instanceof Blob)) await writable.close();
    } catch (error) {
      await writable.abort().catch(() => undefined);
      throw error;
    }
  }

  async openWritable(path: string): Promise<FileSystemWritableFileStream> {
    const { parent, name } = await this.resolveParent(path, true);
    const handle = await parent.getFileHandle(name, { create: true });
    return handle.createWritable({ keepExistingData: false });
  }

  async getFile(path: string): Promise<File> {
    const segments = normalizePath(path);
    if (!segments.length) throw fsError("EISDIR", "根目录不是文件。");
    const name = segments.pop()!;
    const parent = await this.getDirectory(segments, false);
    try {
      return await (await parent.getFileHandle(name)).getFile();
    } catch (error) {
      if ((error as { name?: string })?.name === "TypeMismatchError") {
        throw fsError("EISDIR", `目标是目录：${path}`);
      }
      throw fsError("ENOENT", `文件不存在：${path}`);
    }
  }

  async mkdir(path: string): Promise<void> {
    const segments = normalizePath(path);
    if (!segments.length) return;
    await this.getDirectory(segments, true);
  }

  async rmdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    const segments = normalizePath(path);
    if (!segments.length) throw fsError("EPERM", "不能删除 OPFS 根目录。");
    const name = segments.pop()!;
    const parent = await this.getDirectory(segments, false);
    try {
      await parent.removeEntry(name, { recursive: Boolean(options?.recursive) });
    } catch (error) {
      if ((error as { name?: string })?.name === "NotFoundError") {
        throw fsError("ENOENT", `目录不存在：${path}`);
      }
      if ((error as { name?: string })?.name === "InvalidModificationError") {
        throw fsError("ENOTEMPTY", `目录非空：${path}`);
      }
      throw error;
    }
  }

  async unlink(path: string): Promise<void> {
    const { parent, name } = await this.resolveParent(path, false);
    try {
      const handle = await parent.getFileHandle(name);
      if (!handle) throw fsError("ENOENT", `文件不存在：${path}`);
      await parent.removeEntry(name);
    } catch (error) {
      if ((error as { name?: string })?.name === "TypeMismatchError") {
        throw fsError("EISDIR", `目标是目录：${path}`);
      }
      if ((error as { name?: string })?.name === "NotFoundError") {
        throw fsError("ENOENT", `文件不存在：${path}`);
      }
      throw error;
    }
  }

  async readdir(path: string): Promise<string[]> {
    let directory: FileSystemDirectoryHandle;
    try {
      directory = await this.getDirectory(normalizePath(path), false);
    } catch (error) {
      if ((error as { code?: string })?.code === "ENOTDIR") {
        throw fsError("ENOTDIR", `不是目录：${path}`);
      }
      throw error;
    }
    const names: string[] = [];
    for await (const name of (directory as any).keys()) {
      names.push(String(name));
    }
    return names;
  }

  async stat(path: string) {
    const segments = normalizePath(path);
    if (!segments.length) return statResult("directory");
    let current = this.root;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      const isLast = index === segments.length - 1;
      try {
        current = await current.getDirectoryHandle(segment);
        if (isLast) return statResult("directory");
        continue;
      } catch (error) {
        if ((error as { name?: string })?.name !== "TypeMismatchError") {
          if (!isLast) throw fsError("ENOENT", `路径不存在：${path}`);
          break;
        }
      }
      if (!isLast) throw fsError("ENOTDIR", `不是目录：${path}`);
      try {
        const fileHandle = await current.getFileHandle(segment);
        const file = await fileHandle.getFile();
        return statResult("file", file.size);
      } catch {
        throw fsError("ENOENT", `路径不存在：${path}`);
      }
    }
    throw fsError("ENOENT", `路径不存在：${path}`);
  }

  async lstat(path: string) {
    return this.stat(path);
  }

  async readlink(): Promise<string> {
    throw fsError("ENOSYS", "OPFS 适配器暂不支持符号链接。");
  }

  async symlink(): Promise<void> {
    throw fsError("ENOSYS", "OPFS 适配器暂不支持符号链接。");
  }

  async rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
    try {
      const result = await this.stat(path);
      if (result.isDirectory()) {
        await this.rmdir(path, { recursive: options?.recursive });
      } else {
        await this.unlink(path);
      }
    } catch (error) {
      if (!options?.force && (error as { code?: string })?.code !== "ENOENT") throw error;
    }
  }
}

export class OpfsFs {
  readonly promises: OpfsPromises;

  constructor(root: FileSystemDirectoryHandle) {
    this.promises = new OpfsPromises(root);
  }
}

export async function getNetfetchOpfsRoot(
  create = true
): Promise<FileSystemDirectoryHandle> {
  const storage = navigator.storage as any;
  if (!storage?.getDirectory) {
    throw new Error("当前浏览器不支持 OPFS，请使用较新的 Chrome 或 Edge。");
  }
  const originRoot = (await storage.getDirectory()) as FileSystemDirectoryHandle;
  return originRoot.getDirectoryHandle("netfetch", { create });
}
