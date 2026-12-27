import { Box3, Vector3 } from "three";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import type { SceneObject } from "@camera-path/types/api";
import type { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";

export function resolveExplodedGroup(
  objects: readonly SceneObject[],
  scope: ReturnType<typeof createSceneGroupScope>,
  bounds: Readonly<Record<string, SceneSurfaceBounds>>,
) {
  const id = scope.activeGroupId;
  if (!id) return null;
  const assembled = resolveSceneObjectTransforms(objects);
  if (!assembled.get(id)?.visible) return null;
  const directPositions = new Map<string, Vector3>();
  const memberById = new Map<string, string>();
  const box = new Box3();
  for (const object of objects) {
    const member = scope.selectionId(object.id);
    if (!member) continue;
    memberById.set(object.id, member);
    if (member === object.id)
      directPositions.set(
        member,
        new Vector3().setFromMatrixPosition(assembled.get(member)!.matrix),
      );
    const surface = bounds[object.id];
    if (
      !assembled.get(object.id)?.visible ||
      !surface ||
      object.group ||
      object.light ||
      object.skybox
    )
      continue;
    // Assets don't carry physical mass. Approximate the center by the union of
    // ready, visible, assembled world-space geometry bounds (sphere extents
    // when an adapter has no box). Never use exploded bounds or group pivots.
    const min = surface.min
      ? new Vector3(...surface.min)
      : new Vector3(...surface.center).addScalar(-surface.radius);
    const max = surface.max
      ? new Vector3(...surface.max)
      : new Vector3(...surface.center).addScalar(surface.radius);
    if ([min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isFinite)) {
      box.expandByPoint(min);
      box.expandByPoint(max);
    }
  }
  if (box.isEmpty()) return null;
  return { center: box.getCenter(new Vector3()), directPositions, memberById };
}
