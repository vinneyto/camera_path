import {
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
  type Camera,
} from "three";
import { captureSceneMarkerOverlays } from "./capture-scene-marker-overlays";
import type { CapturedSceneFrame } from "./viewport-frame-capture";

export function copySceneFrame(
  canvas: HTMLCanvasElement,
  camera: Camera,
): CapturedSceneFrame {
  const { width, height } = canvas.getBoundingClientRect();
  const { width: rasterWidth, height: rasterHeight } = canvas;
  const ndcDepth =
    camera.coordinateSystem === WebGPUCoordinateSystem
      ? "zero_to_one"
      : camera.coordinateSystem === WebGLCoordinateSystem
        ? "minus_one_to_one"
        : null;
  const view = camera.matrixWorldInverse.toArray();
  const projection = camera.projectionMatrix.toArray();
  if (
    !(
      width > 0 &&
      width <= 8192 &&
      height > 0 &&
      height <= 8192 &&
      rasterWidth > 0 &&
      rasterHeight > 0
    ) ||
    !ndcDepth ||
    camera.reversedDepth ||
    !view.every(Number.isFinite) ||
    !projection.every(Number.isFinite)
  ) {
    throw new Error("The current scene frame cannot be annotated.");
  }
  const scale = Math.min(
    1,
    4096 / rasterWidth,
    4096 / rasterHeight,
    Math.sqrt(12_000_000 / (rasterWidth * rasterHeight)),
  );
  const pixels = canvas.ownerDocument.createElement("canvas");
  pixels.width = Math.max(1, Math.floor(rasterWidth * scale));
  pixels.height = Math.max(1, Math.floor(rasterHeight * scale));
  const context = pixels.getContext("2d");
  if (!context) throw new Error("Could not copy the rendered scene.");
  // Copy synchronously before the renderer's default framebuffer is presented/cleared.
  context.drawImage(canvas, 0, 0, pixels.width, pixels.height);
  return {
    pixels,
    markerOverlays: captureSceneMarkerOverlays(canvas),
    css_width: width,
    css_height: height,
    view_matrix: view,
    projection_matrix: projection,
    ndc_depth: ndcDepth,
  };
}
