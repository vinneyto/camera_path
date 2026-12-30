import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import type { SceneObject } from "@camera-path/types/api";
import type { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import { resolveGroupRadialLayout } from "@camera-path/scene-runtime/viewport/resolve-group-radial-layout";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";

export type { ExplodedGroupLayout } from "@camera-path/scene-runtime/viewport/resolve-group-radial-layout";

export function resolveExplodedGroup(
  objects: readonly SceneObject[],
  scope: ReturnType<typeof createSceneGroupScope>,
  bounds: Readonly<Record<string, SceneSurfaceBounds>>,
) {
  const id = scope.activeGroupId;
  if (!id) return null;
  const assembled = resolveSceneObjectTransforms(objects);
  if (!assembled.get(id)?.visible) return null;
  return resolveGroupRadialLayout(
    objects,
    scope.selectionId,
    bounds,
    (partId) => assembled.get(partId)?.visible === true,
  );
}
