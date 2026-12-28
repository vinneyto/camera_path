import type { SceneObject } from "./api";
import { sceneModelSourceKey } from "./scene-model-source-key";

export function sameSceneModelGeometry(
  id: string,
  canonical: ReadonlyMap<string, SceneObject>,
  displayed: ReadonlyMap<string, SceneObject>,
  sameLifetime?: (id: string) => boolean,
) {
  // Reindexing (or renewing a signed URL) never changes geometry. A new
  // incarnation, source, pose, or parent chain describes a different surface.
  for (let cursor: string | null = id; cursor !== null;) {
    const item: SceneObject | undefined = displayed.get(cursor);
    const saved = canonical.get(cursor);
    if (!item || !saved || sameLifetime?.(cursor) === false) return false;
    if (
      item !== saved &&
      (Boolean(item.group) !== Boolean(saved.group) ||
        item.parent_id !== saved.parent_id ||
        item.visible !== saved.visible ||
        (cursor === id &&
          sceneModelSourceKey(item) !== sceneModelSourceKey(saved)) ||
        (item.local_matrix || saved.local_matrix
          ? !item.local_matrix ||
            !saved.local_matrix ||
            item.local_matrix.some(
              (value, i) => value !== saved.local_matrix![i],
            )
          : item.position.some((value, i) => value !== saved.position[i]) ||
            item.quaternion.some((value, i) => value !== saved.quaternion[i]) ||
            item.scale.some((value, i) => value !== saved.scale[i])))
    )
      return false;
    cursor = item.parent_id;
  }
  return true;
}
