import type { RenderPipelineContextValue } from "@camera-path/render-pipeline";
import {
  cameraFar,
  cameraNear,
  modelViewProjection,
  perspectiveDepthToViewZ,
  screenUV,
} from "three/tsl";
import { Line2NodeMaterial, type Node } from "three/webgpu";

import type { ScreenSpacePixelLineOptions } from "./create-screen-space-pixel-line";

export function createWebGpuScreenSpaceLineMaterial(
  options: ScreenSpacePixelLineOptions,
  getOpaqueViewDepth?: RenderPipelineContextValue["getOpaqueViewDepth"],
) {
  const material = new Line2NodeMaterial({
    ...options,
    toneMapped: false,
    worldUnits: false,
  });
  if (getOpaqueViewDepth) {
    // Line2 expands the quad in clip space. Use its actual raster depth,
    // not positionView (which is based on the unexpanded template vertices).
    const clip = modelViewProjection as Node<"vec4">;
    const depth = clip.z.div(clip.w);
    const viewDepth = perspectiveDepthToViewZ(
      depth,
      cameraNear,
      cameraFar,
    ).negate();
    material.maskNode = viewDepth.lessThanEqual(getOpaqueViewDepth(screenUV));
  }
  return material;
}
