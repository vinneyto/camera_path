import type { CommentSceneView } from "@camera-path/types/api";
import {
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
  type Camera,
} from "three";

/** Read the renderer's actual lens, pose and buffer size, without touching pixels. */
export function readSceneFrameMetadata(
  canvas: HTMLCanvasElement,
  camera: Camera,
): CommentSceneView {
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
  return {
    version: 1,
    css_width: width,
    css_height: height,
    raster_width: rasterWidth,
    raster_height: rasterHeight,
    view_matrix: view,
    projection_matrix: projection,
    ndc_depth: ndcDepth,
  };
}
