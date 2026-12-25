import { formatBytes } from "./format";
import { sha256FileInWorker } from "./hash-file";
import { parseImageReference } from "./image-ref";
import { TarWriter } from "./tar";
import { backendJson } from "./transport";
import type {
  DockerPullResult,
  NativeDockerLayer,
  NativeDockerPlan,
  NativeLayerMatch,
  ProgressUpdate,
  TransportConfig
} from "./types";

export interface RegistryConnectionResult {
  registryHost: string;
  repository: string;
  registryStatus: number;
  authHost: string | null;
  authScheme: string;
}

interface PullOptions {
  image: string;
  platform: string;
  taskId: string;
  config: TransportConfig;
  signal?: AbortSignal;
  onProgress?: (update: ProgressUpdate) => void;
}

interface BackendDockerPlan {
  taskId: string;
  image: string;
  registryHost: string;
  repository: string;
  reference: string;
  displayName: string;
  platform: string;
  fileName: string;
  configDigest: string;
  configBytesBase64: string;
  layers: NativeDockerLayer[];
  archiveManifest: NativeDockerPlan["archiveManifest"];
  repositories: NativeDockerPlan["repositories"];
  totalCompressedBytes: number;
}

interface BackendDockerResolveResponse {
  ok: true;
  plan: BackendDockerPlan;
  metadataBytes: number;
  registryStatus: number;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("任务已取消。", "AbortError");
  }
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function taskPath(taskId: string, suffix: string): string {
  return `netfetch-docker-${taskId}-${suffix}`;
}

async function createOpfsFile(root: any, name: string): Promise<{ handle: any; writable: any }> {
  const handle = await root.getFileHandle(name, { create: true });
  const writable = await handle.createWritable({ keepExistingData: false });
  return { handle, writable };
}

function cleanConfigForLegacyLayer(config: Record<string, any>, id: string, parentId: string) {
  const layerConfig = structuredClone(config);
  delete layerConfig.history;
  delete layerConfig.rootfs;
  delete layerConfig.rootfS;
  layerConfig.id = id;
  if (parentId) layerConfig.parent = parentId;
  return layerConfig;
}

function makeLayerMetadata(
  config: Record<string, any>,
  layerIndex: number,
  layerCount: number,
  id: string,
  parentId: string
) {
  if (layerIndex === layerCount - 1) return cleanConfigForLegacyLayer(config, id, parentId);
  const history = (config.history || []).filter((item: any) => item.empty_layer !== true);
  const item = history[layerIndex] || {};
  return {
    created: item.created || config.created || "1970-01-01T00:00:00Z",
    container_config: {
      Hostname: "",
      Domainname: "",
      User: "",
      AttachStdin: false,
      AttachStdout: false,
      AttachStderr: false,
      Tty: false,
      OpenStdin: false,
      StdinOnce: false,
      Env: null,
      Cmd: item.created_by ? [item.created_by] : null,
      Image: "",
      Volumes: null,
      WorkingDir: "",
      Entrypoint: null,
      OnBuild: null,
      Labels: null
    },
    id,
    ...(parentId ? { parent: parentId } : {})
  };
}

export async function cleanupDockerTask(taskId: string): Promise<void> {
  const storage = navigator.storage as any;
  if (!storage?.getDirectory) return;
  const root = await storage.getDirectory();
  const prefix = `netfetch-docker-${taskId}-`;
  const entries: string[] = [];
  for await (const [name] of root.entries()) {
    if (String(name).startsWith(prefix)) entries.push(String(name));
  }
  await Promise.all(entries.map((name) => root.removeEntry(name).catch(() => undefined)));
}

export async function cleanupDockerResult(result: DockerPullResult | null): Promise<void> {
  if (!result) return;
  URL.revokeObjectURL(result.objectUrl);
  await cleanupDockerTask(result.taskId);
}

export async function checkRegistryConnection(
  image: string,
  config: TransportConfig
): Promise<RegistryConnectionResult> {
  parseImageReference(image);
  const response = await backendJson<{ ok: true } & RegistryConnectionResult>(
    config,
    "api/docker/check",
    {
      method: "POST",
      body: JSON.stringify({ image })
    },
    "Docker Registry check"
  );
  return {
    registryHost: response.registryHost,
    repository: response.repository,
    registryStatus: response.registryStatus,
    authHost: response.authHost,
    authScheme: response.authScheme
  };
}

export async function prepareNativeDockerPull(
  options: PullOptions
): Promise<NativeDockerPlan> {
  throwIfAborted(options.signal);
  const emit = (update: ProgressUpdate) => options.onProgress?.(update);
  emit({
    percent: 2,
    message: "后端正在读取 Token、Manifest 和 Layer 的临时 CDN 地址…"
  });
  const response = await backendJson<BackendDockerResolveResponse>(
    options.config,
    "api/docker/resolve",
    {
      method: "POST",
      body: JSON.stringify({ image: options.image, platform: options.platform }),
      signal: options.signal
    },
    "Docker metadata"
  );
  throwIfAborted(options.signal);
  const plan = response.plan;
  const normalized: NativeDockerPlan = {
    taskId: options.taskId,
    image: plan.image,
    registryHost: plan.registryHost,
    repository: plan.repository,
    reference: plan.reference,
    displayName: plan.displayName,
    platform: plan.platform,
    fileName: plan.fileName,
    configDigest: plan.configDigest,
    configBytes: base64ToBytes(plan.configBytesBase64),
    layers: plan.layers,
    archiveManifest: plan.archiveManifest,
    repositories: plan.repositories,
    totalCompressedBytes: plan.totalCompressedBytes,
    metadataBytes: response.metadataBytes
  };
  emit({
    percent: 20,
    message: `已取得 ${normalized.layers.length} 个临时下载地址；后端仅传输 ${formatBytes(response.metadataBytes)} 元数据。`,
    kind: "success"
  });
  return normalized;
}

export function triggerNativeLayerDownloads(
  plan: NativeDockerPlan,
  onlyIndex?: number,
  staggerMs = 1200
): number[] {
  const trigger = (layer: NativeDockerPlan["layers"][number]) => {
    const anchor = document.createElement("a");
    anchor.href = layer.downloadUrl;
    anchor.download = layer.suggestedName;
    anchor.rel = "noopener noreferrer";
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  };

  if (onlyIndex !== undefined) {
    const layer = plan.layers.find((item) => item.index === onlyIndex);
    if (layer) trigger(layer);
    return [];
  }

  // Smaller layers complete first; leaving large layers for last keeps active
  // downloads visible while Chrome's multiple-download prompt is approved.
  const ordered = [...plan.layers].sort((left, right) => left.size - right.size);
  const timers: number[] = [];
  ordered.forEach((layer, position) => {
    if (position === 0) {
      trigger(layer);
      return;
    }
    timers.push(
      window.setTimeout(() => trigger(layer), position * staggerMs)
    );
  });
  return timers;
}

async function sha256File(
  file: File,
  signal?: AbortSignal,
  onProgress?: (readBytes: number, totalBytes: number) => void
): Promise<string> {
  throwIfAborted(signal);
  return sha256FileInWorker(file, { signal, onProgress });
}

export interface NativeMatchSummary {
  matches: NativeLayerMatch[];
  inspectedFiles: number;
  hashedFiles: number;
  unmatchedLayers: number[];
}

export async function matchNativeDockerLayers(
  plan: NativeDockerPlan,
  files: File[],
  options: {
    signal?: AbortSignal;
    onProgress?: (update: ProgressUpdate) => void;
  } = {}
): Promise<NativeMatchSummary> {
  const { signal, onProgress } = options;
  const matches: NativeLayerMatch[] = [];
  const matchedIndexes = new Set<number>();
  let hashedFiles = 0;

  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    throwIfAborted(signal);
    const file = files[fileIndex];
    const unresolved = plan.layers.filter((layer) => !matchedIndexes.has(layer.index));
    if (!unresolved.length) break;
    const sizedCandidates = unresolved.filter(
      (layer) => layer.size > 0 && layer.size === file.size
    );
    const candidates = sizedCandidates.length
      ? sizedCandidates
      : unresolved.filter((layer) => layer.size === 0);
    if (!candidates.length) continue;

    onProgress?.({
      percent: 10 + Math.round((fileIndex / Math.max(files.length, 1)) * 80),
      message: `校验文件 ${fileIndex + 1}/${files.length}：${file.name}（${formatBytes(file.size)}）`
    });
    const digestHex = await sha256File(file, signal, (readBytes) => {
      if (!file.size) return;
      const fileFraction = readBytes / file.size;
      onProgress?.({
        percent:
          10 +
          Math.round(
            ((fileIndex + fileFraction) / Math.max(files.length, 1)) * 80
          ),
        message: `计算 SHA-256 ${file.name} · ${Math.round(fileFraction * 100)}%`
      });
    });
    hashedFiles += 1;
    const fullDigest = `sha256:${digestHex}`;
    for (const layer of plan.layers) {
      if (layer.digest.toLowerCase() === fullDigest && !matchedIndexes.has(layer.index)) {
        matchedIndexes.add(layer.index);
        matches.push({
          index: layer.index,
          fileName: file.name,
          file,
          digest: fullDigest
        });
      }
    }
  }

  matches.sort((a, b) => a.index - b.index);
  const unmatchedLayers = plan.layers
    .filter((layer) => !matchedIndexes.has(layer.index))
    .map((layer) => layer.index);
  onProgress?.({
    percent: 100,
    message:
      unmatchedLayers.length === 0
        ? `全部 ${plan.layers.length} 个 Layer 已通过 SHA-256 校验。`
        : `已匹配 ${matches.length}/${plan.layers.length} 个 Layer；还需要 ${unmatchedLayers.length} 个文件。`,
    kind: unmatchedLayers.length === 0 ? "success" : "warning"
  });
  return {
    matches,
    inspectedFiles: files.length,
    hashedFiles,
    unmatchedLayers
  };
}

export async function assembleNativeDockerArchive(
  plan: NativeDockerPlan,
  matches: NativeLayerMatch[],
  options: {
    signal?: AbortSignal;
    onProgress?: (update: ProgressUpdate) => void;
  } = {}
): Promise<DockerPullResult> {
  const { signal, onProgress } = options;
  const emit = (update: ProgressUpdate) => onProgress?.(update);
  const matchMap = new Map(matches.map((match) => [match.index, match]));
  const missing = plan.layers.filter((layer) => !matchMap.has(layer.index));
  if (missing.length) {
    throw new Error(`还有 ${missing.length} 个 Layer 文件未匹配，不能组装镜像。`);
  }

  const storage = navigator.storage as any;
  if (!storage?.getDirectory) {
    throw new Error("当前浏览器不支持 OPFS 大文件写入，请使用较新的 Chrome 或 Edge。");
  }
  const root = await storage.getDirectory();
  const archiveName = taskPath(plan.taskId, "archive.tar");
  const archive = await createOpfsFile(root, archiveName);
  const tar = new TarWriter(archive.writable);
  let archiveClosed = false;
  const config = JSON.parse(
    new TextDecoder().decode(plan.configBytes)
  ) as Record<string, any>;

  try {
    throwIfAborted(signal);
    emit({ percent: 2, message: "正在写入 Docker archive 清单与配置…" });
    await tar.addBytes(
      "manifest.json",
      new TextEncoder().encode(JSON.stringify(plan.archiveManifest))
    );
    await tar.addBytes(
      "repositories",
      new TextEncoder().encode(JSON.stringify(plan.repositories))
    );
    await tar.addBytes(
      `${plan.configDigest.slice("sha256:".length)}.json`,
      plan.configBytes
    );

    for (let index = 0; index < plan.layers.length; index += 1) {
      throwIfAborted(signal);
      const layer = plan.layers[index];
      const match = matchMap.get(layer.index)!;
      const uncompressedName = taskPath(plan.taskId, `layer-${index}.tar`);
      const output = await createOpfsFile(root, uncompressedName);
      const mediaType = layer.mediaType.toLowerCase();
      const isGzip =
        mediaType.includes("gzip") ||
        mediaType.endsWith(".gzip") ||
        mediaType.endsWith("+gzip");
      if (mediaType.includes("zstd")) {
        throw new Error(`Layer ${index + 1} 使用 zstd 压缩，当前浏览器导出暂不支持。`);
      }
      emit({
        percent: 4 + Math.round((index / plan.layers.length) * 88),
        message: `流式解压 layer ${index + 1}/${plan.layers.length}：${match.fileName}`
      });
      if (isGzip) {
        if (typeof DecompressionStream !== "function") {
          throw new Error("当前浏览器不支持 gzip 流解压，请使用较新的 Chrome 或 Edge。");
        }
        await match.file
          .stream()
          .pipeThrough(new DecompressionStream("gzip"))
          .pipeTo(output.writable);
      } else {
        await match.file.stream().pipeTo(output.writable);
      }
      throwIfAborted(signal);
      const uncompressed = (await output.handle.getFile()) as File;
      await tar.addBytes(`${layer.layerId}/VERSION`, new TextEncoder().encode("1.0"));
      const metadata = makeLayerMetadata(
        config,
        index,
        plan.layers.length,
        layer.layerId,
        index ? plan.layers[index - 1].layerId : ""
      );
      await tar.addBytes(
        `${layer.layerId}/json`,
        new TextEncoder().encode(JSON.stringify(metadata))
      );
      await tar.addStream(
        `${layer.layerId}/layer.tar`,
        uncompressed.stream() as ReadableStream<Uint8Array>,
        uncompressed.size
      );
      await root.removeEntry(uncompressedName);
      emit({
        percent: 92 + Math.round(((index + 1) / plan.layers.length) * 7),
        message: `已组装 layer ${index + 1}/${plan.layers.length}`
      });
    }

    await tar.close();
    archiveClosed = true;
    const archiveFile = (await archive.handle.getFile()) as File;
    const objectUrl = URL.createObjectURL(archiveFile);
    emit({
      percent: 100,
      message: `本地组装完成：${plan.fileName}（${formatBytes(archiveFile.size)}）`,
      kind: "success"
    });
    return {
      taskId: plan.taskId,
      image: plan.image,
      registryHost: plan.registryHost,
      repository: plan.repository,
      reference: plan.reference,
      platform: plan.platform,
      fileName: plan.fileName,
      archiveName,
      archiveFile,
      objectUrl,
      layerCount: plan.layers.length,
      totalCompressedBytes: plan.totalCompressedBytes,
      strategy: "native"
    };
  } catch (error) {
    if (!archiveClosed) await tar.abort(error).catch(() => undefined);
    await cleanupDockerTask(plan.taskId);
    throw error;
  }
}

export async function saveDockerArchive(
  result: DockerPullResult,
  fileHandle: any | null,
  onProgress?: (update: ProgressUpdate) => void
): Promise<void> {
  if (fileHandle) {
    const writable = await fileHandle.createWritable();
    try {
      await result.archiveFile.stream().pipeTo(writable);
    } catch (error) {
      await writable.abort().catch(() => undefined);
      throw error;
    }
  } else {
    const anchor = document.createElement("a");
    anchor.href = result.objectUrl;
    anchor.download = result.fileName;
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }
  onProgress?.({
    percent: 100,
    message: `已保存 ${result.fileName}，可执行：docker load -i ${result.fileName}`,
    kind: "success"
  });
}
