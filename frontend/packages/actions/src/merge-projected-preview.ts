import type { SceneObject } from "@camera-path/types/api";

/** Merge only materialized changes from a standalone, compatible projection. */
export function mergeProjectedPreview(
  combined: readonly SceneObject[],
  canonical: ReadonlyMap<string, SceneObject>,
  standalone: readonly SceneObject[],
  ids: ReadonlyMap<string, symbol>,
  projectedIds: ReadonlyMap<string, symbol>,
  savedIds: ReadonlyMap<string, symbol>,
): SceneObject[] {
  const objects = new Map(combined.map((object) => [object.id, object]));
  for (const id of canonical.keys()) {
    if (projectedIds.has(id)) continue;
    if (ids.get(id) !== savedIds.get(id))
      throw new Error(
        "A projected removal no longer names the saved placement.",
      );
    objects.delete(id);
  }
  for (const object of standalone) {
    const { id } = object;
    if (canonical.get(id) === object) continue;
    if (ids.get(id) !== savedIds.get(id))
      throw new Error("A projected result overlaps an occupied placement ID.");
    objects.set(id, object);
  }
  const slots = new Set<number>();
  let skybox = false;
  for (const object of objects.values()) {
    if (slots.has(object.sort_order) || (skybox && object.skybox))
      throw new Error("A projected result overlaps a sorted output or skybox.");
    slots.add(object.sort_order);
    skybox ||= !!object.skybox;
  }
  return [...objects.values()].sort((a, b) => a.sort_order - b.sort_order);
}
