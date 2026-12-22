import {
  DoubleSide,
  LineBasicMaterial,
  MeshBasicMaterial,
  type ColorRepresentation,
} from "three";
import { positionView, screenUV } from "three/tsl";
import { LineBasicNodeMaterial, MeshBasicNodeMaterial } from "three/webgpu";
import type { SceneRenderPipeline } from "./render-pipeline-types";

export function createDepthTestedDecorationMaterials(
  {
    color,
    fillOpacity,
    outlineOpacity,
  }: {
    color: ColorRepresentation;
    fillOpacity: number;
    outlineOpacity: number;
  },
  getOpaqueViewDepth: SceneRenderPipeline["getOpaqueViewDepth"] | undefined,
) {
  const common = { color, transparent: true, toneMapped: false };
  const fill = {
    ...common,
    opacity: fillOpacity,
    side: DoubleSide,
    forceSinglePass: true,
  };
  const outline = { ...common, opacity: outlineOpacity };
  if (!getOpaqueViewDepth) {
    return {
      fill: new MeshBasicMaterial({ ...fill, depthWrite: false }),
      outline: new LineBasicMaterial({ ...outline, depthWrite: false }),
    };
  }

  // The compositor compares only the nearest decoration depth. Discard each
  // fragment behind opaque geometry before it can blend with nearer decoration.
  const visible = positionView.z
    .negate()
    .lessThanEqual(getOpaqueViewDepth(screenUV));
  const fillMaterial = new MeshBasicNodeMaterial({
    ...fill,
    depthWrite: true,
    // Let the coplanar boundary draw over the fill despite rasterization differences.
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  const outlineMaterial = new LineBasicNodeMaterial({
    ...outline,
    depthWrite: true,
  });
  fillMaterial.maskNode = visible;
  outlineMaterial.maskNode = visible;
  return { fill: fillMaterial, outline: outlineMaterial };
}
