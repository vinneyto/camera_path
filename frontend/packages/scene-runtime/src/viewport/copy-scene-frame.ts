import type { CommentSceneView } from "@camera-path/types/api";
import { captureSceneMarkerOverlays } from "./capture-scene-marker-overlays";
import {
  MAX_COMMENT_RASTER_PIXELS,
  MAX_COMMENT_RASTER_SIDE,
} from "./comment-raster-limits";
import type { CapturedSceneFrame } from "./viewport-frame-capture";

export function copySceneFrame(
  canvas: HTMLCanvasElement,
  view: CommentSceneView,
  appearance: { backdrop?: string; mask?: HTMLCanvasElement } = {},
): CapturedSceneFrame {
  const {
    css_width,
    css_height,
    raster_width: rasterWidth,
    raster_height: rasterHeight,
    view_matrix,
    projection_matrix,
    ndc_depth,
  } = view;
  const scale = Math.min(
    1,
    MAX_COMMENT_RASTER_SIDE / rasterWidth,
    MAX_COMMENT_RASTER_SIDE / rasterHeight,
    Math.sqrt(MAX_COMMENT_RASTER_PIXELS / (rasterWidth * rasterHeight)),
  );
  const pixels = canvas.ownerDocument.createElement("canvas");
  pixels.width = Math.max(1, Math.floor(rasterWidth * scale));
  pixels.height = Math.max(1, Math.floor(rasterHeight * scale));
  const context = pixels.getContext("2d");
  if (!context) throw new Error("Could not copy the rendered scene.");
  if (appearance.backdrop) {
    context.fillStyle = appearance.backdrop;
    context.fillRect(0, 0, pixels.width, pixels.height);
  }
  // Copy synchronously before the renderer's default framebuffer is presented/cleared.
  context.drawImage(canvas, 0, 0, pixels.width, pixels.height);
  if (appearance.mask)
    context.drawImage(appearance.mask, 0, 0, pixels.width, pixels.height);
  return {
    pixels,
    markerOverlays: captureSceneMarkerOverlays(canvas),
    css_width,
    css_height,
    view_matrix,
    projection_matrix,
    ndc_depth,
  };
}
