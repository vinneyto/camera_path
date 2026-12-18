import type { ViewerViewport } from "./agent-viewer-api";

export function validateViewerViewport(value: ViewerViewport): ViewerViewport {
  if (
    !value ||
    ![value.cssWidth, value.cssHeight].every(
      (size) => Number.isFinite(size) && size > 0 && size <= 8192,
    ) ||
    ![value.rasterWidth, value.rasterHeight].every(
      (size) => Number.isInteger(size) && size > 0 && size <= 4096,
    ) ||
    value.rasterWidth * value.rasterHeight > 12_000_000
  ) {
    throw new Error(
      "Invalid viewport: CSS dimensions must be positive and <=8192; raster dimensions must be positive integers <=4096, at most 12M pixels.",
    );
  }
  return { ...value };
}
