import type { SceneObject } from "./api";

/** Root-only globals ignore ancestry; spatial lights inherit it like models. */
export function hasVisibleSceneLights(
  objects: readonly SceneObject[] | undefined,
) {
  const byId = new Map(objects?.map((row) => [row.id, row]));
  return (
    objects?.some((object) => {
      if (!object.visible || !object.light) return false;
      if (object.light.type !== "point") return true;
      let id = object.parent_id;
      let remaining = byId.size;
      while (id !== null) {
        const parent = byId.get(id);
        if (!parent?.visible || remaining-- === 0) return false;
        id = parent.parent_id;
      }
      return true;
    }) ?? false
  );
}
