import type { SceneSurfaceHit } from "@camera-path/scene-runtime/surface";
import {
  sortRenderPipelineIntersections,
  isViewportPickVisible,
  readViewportPickPresentation,
} from "@camera-path/render-pipeline";
import type { Object3D, Raycaster } from "three";

export function raycastPlacementSurfaces(
  scene: Object3D,
  raycaster: Raycaster,
): SceneSurfaceHit | null {
  scene.updateMatrixWorld(true);
  const targets: Object3D[] = [];
  const presentation = readViewportPickPresentation(scene);
  if (presentation && !presentation.isCurrent()) return null;
  const visit = (object: Object3D) => {
    if (
      object.userData.sceneSurfacePickable &&
      (!presentation || isViewportPickVisible(scene, object))
    )
      targets.push(object);
  };
  if (presentation) scene.traverse(visit);
  else scene.traverseVisible(visit);
  const hit = sortRenderPipelineIntersections(
    raycaster.intersectObjects(targets, false),
  )[0];
  if (!hit) return null;
  return {
    position: hit.point.toArray(),
    normal:
      hit.face?.normal
        .clone()
        .transformDirection(hit.object.matrixWorld)
        .toArray() ?? raycaster.ray.direction.clone().negate().toArray(),
  };
}
