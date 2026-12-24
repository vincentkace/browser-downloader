import { createSHA256 } from "hash-wasm";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<{ id: string; file: File }>) => void) | null;
  postMessage: (message: unknown) => void;
};

scope.onmessage = async (event) => {
  const { id, file } = event.data;
  try {
    const hasher = await createSHA256();
    hasher.init();
    const reader = file.stream().getReader();
    let readBytes = 0;
    let lastProgressAt = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.byteLength) {
          hasher.update(value);
          readBytes += value.byteLength;
          const now = performance.now();
          if (now - lastProgressAt > 120 || readBytes === file.size) {
            lastProgressAt = now;
            scope.postMessage({
              id,
              type: "progress",
              readBytes,
              totalBytes: file.size
            });
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    scope.postMessage({ id, type: "done", digest: hasher.digest("hex") });
  } catch (error) {
    scope.postMessage({
      id,
      type: "error",
      message: error instanceof Error ? error.message : String(error)
    });
  }
};
