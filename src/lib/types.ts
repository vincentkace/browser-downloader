export type TrafficRoute = "direct" | "gateway";

export interface TrafficEvent {
  url: string;
  route: TrafficRoute;
  bytes: number;
  label?: string;
}

export interface BackendConfig {
  backendUrl: string;
  onBytes?: (event: TrafficEvent) => void;
}

export type TransportConfig = BackendConfig;

export interface ProgressUpdate {
  percent: number;
  message: string;
  kind?: "info" | "success" | "warning" | "error";
}

export interface GitCloneResult {
  id: string;
  dir: string;
  remoteUrl: string;
  origin: string;
  repoName: string;
  label: string;
  branch: string;
  branches: string[];
  tags: string[];
  headSha: string;
  source: "swh-hybrid" | "rest-hybrid" | "smart-http";
  sourceSummary: string;
  apiCalls: number;
  metadataRequests: number;
  nativeDownloadBytes: number;
  nativeBytesEstimated: boolean;
}

export interface DockerPullResult {
  taskId: string;
  image: string;
  registryHost: string;
  repository: string;
  reference: string;
  platform: string;
  fileName: string;
  archiveName: string;
  archiveFile: File;
  objectUrl: string;
  layerCount: number;
  totalCompressedBytes: number;
  strategy: "native";
}

export interface NativeDockerLayer {
  index: number;
  digest: string;
  size: number;
  mediaType: string;
  layerId: string;
  downloadUrl: string;
  suggestedName: string;
}

export interface NativeDockerPlan {
  taskId: string;
  image: string;
  registryHost: string;
  repository: string;
  reference: string;
  displayName: string;
  platform: string;
  fileName: string;
  configDigest: string;
  configBytes: Uint8Array;
  layers: NativeDockerLayer[];
  archiveManifest: Array<{
    Config: string;
    RepoTags: string[];
    Layers: string[];
  }>;
  repositories: Record<string, Record<string, string>>;
  totalCompressedBytes: number;
  metadataBytes?: number;
}

export interface NativeLayerMatch {
  index: number;
  fileName: string;
  file: File;
  digest: string;
}

export interface DiagnosticResult {
  id: string;
  label: string;
  target: string;
  ok: boolean;
  status?: number;
  detail: string;
  durationMs: number;
  hint: string;
}
