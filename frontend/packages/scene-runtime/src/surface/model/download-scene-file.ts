import type { GaussianCloudLoadProgress } from "@camera-path/scene-runtime/surface/model/gaussian-cloud-load-progress";

// Matches the library upload limit. Do not preallocate from larger responses.
const MAX_LIBRARY_FILE_BYTES = 2 * 1024 ** 3;

export async function downloadSceneFile(
  url: string,
  signal: AbortSignal,
  onProgress: ((progress: GaussianCloudLoadProgress) => void) | undefined,
  errorMessage: (response: Response) => string,
): Promise<ArrayBuffer> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(errorMessage(response));
  signal.throwIfAborted();

  const contentLength = response.headers.get("Content-Length");
  const length = /^\d+$/.test(contentLength ?? "") ? Number(contentLength) : 0;
  // Compressed responses report wire length, while ReadableStream exposes decoded bytes.
  const total =
    length > 0 &&
    length <= MAX_LIBRARY_FILE_BYTES &&
    !response.headers.get("Content-Encoding")
      ? length
      : null;
  const report = (loaded: number) =>
    onProgress?.({
      fraction: total === null ? null : (loaded / total) * 0.9,
      loadedBytes: loaded,
      totalBytes: total,
      phase: "download",
    });

  if (total === null || !response.body) {
    report(0);
    signal.throwIfAborted();
    const buffer = await response.arrayBuffer();
    signal.throwIfAborted();
    if (total !== null && buffer.byteLength !== total) {
      throw new Error("Scene file length did not match Content-Length");
    }
    report(buffer.byteLength);
    return buffer;
  }

  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    report(0);
    signal.throwIfAborted();
    const bytes = new Uint8Array(total);
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (loaded + value.byteLength > total) {
        throw new Error("Scene file length did not match Content-Length");
      }
      bytes.set(value, loaded);
      loaded += value.byteLength;
      report(loaded);
      signal.throwIfAborted();
    }
    if (loaded !== total) {
      throw new Error("Scene file length did not match Content-Length");
    }
    return bytes.buffer;
  } catch (error) {
    if (!signal.aborted) cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
