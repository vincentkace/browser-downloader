export function sha256FileInWorker(
  file: File,
  options: {
    signal?: AbortSignal;
    onProgress?: (readBytes: number, totalBytes: number) => void;
  } = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const worker = new Worker(new URL("../workers/hash.worker.ts", import.meta.url), {
      type: "module"
    });
    const cleanup = () => {
      options.signal?.removeEventListener("abort", handleAbort);
      worker.terminate();
    };
    const handleAbort = () => {
      cleanup();
      reject(new DOMException("任务已取消。", "AbortError"));
    };
    if (options.signal?.aborted) {
      handleAbort();
      return;
    }
    options.signal?.addEventListener("abort", handleAbort, { once: true });
    worker.onmessage = (
      event: MessageEvent<
        | { id: string; type: "progress"; readBytes: number; totalBytes: number }
        | { id: string; type: "done"; digest: string }
        | { id: string; type: "error"; message: string }
      >
    ) => {
      if (event.data.id !== id) return;
      if (event.data.type === "progress") {
        options.onProgress?.(event.data.readBytes, event.data.totalBytes);
        return;
      }
      cleanup();
      if (event.data.type === "done") resolve(event.data.digest);
      else reject(new Error(event.data.message));
    };
    worker.onerror = (event) => {
      cleanup();
      reject(new Error(event.message || "哈希计算 Worker 运行失败。"));
    };
    worker.postMessage({ id, file });
  });
}
