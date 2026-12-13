import { downloadSceneFile } from "../../model/download-scene-file";
import type { GaussianCloudLoadProgress } from "../../model/gaussian-cloud-load-progress";

export function downloadGaussianCloud(
  url: string,
  signal: AbortSignal,
  onProgress?: (progress: GaussianCloudLoadProgress) => void,
) {
  return downloadSceneFile(
    url,
    signal,
    onProgress,
    (response) =>
      `Gaussian fetch failed: ${response.status} ${response.statusText}`,
  );
}
