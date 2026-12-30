import type { SceneObject } from "@camera-path/types/api";

export function sceneObjectsByParent(objects: readonly SceneObject[]) {
  const byParent = new Map<string | null, SceneObject[]>();
  for (const object of objects) {
    const siblings = byParent.get(object.parent_id);
    if (siblings) siblings.push(object);
    else byParent.set(object.parent_id, [object]);
  }
  return byParent;
}
