import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import type { SceneObject } from "@camera-path/types/api";

/** A saved group transform also moves every descendant; never edit through a different proposed subtree. */
export function isCanonicalGroupSelection(
  path: readonly string[],
  groupId: string,
  canonical: readonly SceneObject[],
  displayed: readonly SceneObject[],
  isCanonical: (id: string) => boolean,
) {
  const nested = [...path, groupId];
  const saved = createSceneGroupScope(canonical, nested);
  const shown = createSceneGroupScope(displayed, nested);
  if (
    saved.activeGroupId !== groupId ||
    shown.activeGroupId !== groupId ||
    !isCanonical(groupId)
  )
    return false;
  if (canonical === displayed) return true;
  const savedMembers = new Set(
    canonical
      .filter((object) => saved.selectionId(object.id) !== null)
      .map((object) => object.id),
  );
  for (const object of displayed) {
    if (shown.selectionId(object.id) === null) continue;
    if (!savedMembers.delete(object.id) || !isCanonical(object.id))
      return false;
  }
  return savedMembers.size === 0;
}
