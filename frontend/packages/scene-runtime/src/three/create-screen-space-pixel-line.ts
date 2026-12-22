import type { RenderPipelineContextValue } from "@camera-path/render-pipeline";
import type { ColorRepresentation } from "three";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";

import { createWebGlScreenSpacePixelLine } from "./create-webgl-screen-space-pixel-line";
import { createWebGpuScreenSpaceLine } from "./create-webgpu-screen-space-line";
import { createWebGpuScreenSpaceLineMaterial } from "./create-webgpu-screen-space-line-material";

export interface ScreenSpacePixelLineOptions {
  color: ColorRepresentation;
  depthTest: boolean;
  depthWrite: boolean;
  linewidth: number;
  transparent: boolean;
}

/** Straight segments with a width in CSS pixels, separate from WebGL's world-radius tubes. */
export function createScreenSpacePixelLine(
  renderer: object,
  positions: number[],
  options: ScreenSpacePixelLineOptions,
  getOpaqueViewDepth?: RenderPipelineContextValue["getOpaqueViewDepth"],
) {
  const geometry = new LineGeometry().setPositions(positions);
  if ("isWebGPURenderer" in renderer && renderer.isWebGPURenderer === true) {
    return createWebGpuScreenSpaceLine(
      geometry,
      createWebGpuScreenSpaceLineMaterial(options, getOpaqueViewDepth),
    );
  }
  return createWebGlScreenSpacePixelLine(geometry, options);
}
