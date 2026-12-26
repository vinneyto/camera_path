import type { SceneObject } from "./api";

/** An editor projection of the displayed hierarchy, never a scene mutation. */
export function createSceneGroupScope(
  objects: readonly SceneObject[],
  requestedPath: readonly string[],
) {
  const byId = new Map(objects.map((object) => [object.id, object]));
  function selectionAt(id: string, activeGroupId: string | null) {
    if (!byId.has(id) || id === activeGroupId) return null;
    let target = id;
    let remaining = byId.size;
    for (
      let cursor = byId.get(id);
      cursor;
      cursor = byId.get(cursor.parent_id!)
    ) {
      if (remaining-- === 0) return null;
      if (cursor.id === activeGroupId) return target;
      if (cursor.group) target = cursor.id;
    }
    return activeGroupId === null ? target : null;
  }
  let depth = 0;
  for (const id of requestedPath) {
    if (
      !byId.get(id)?.group ||
      selectionAt(id, requestedPath[depth - 1] ?? null) !== id
    )
      break;
    depth++;
  }
  const path =
    depth === requestedPath.length
      ? requestedPath
      : requestedPath.slice(0, depth);
  const activeGroupId = path.at(-1) ?? null;
  return {
    path,
    activeGroupId,
    selectionId: (id: string) => selectionAt(id, activeGroupId),
  };
}
