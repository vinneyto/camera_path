import type { SceneObject } from "@camera-path/types/api";

export function filterSceneObjectHierarchy(
  byId: ReadonlyMap<string, SceneObject>,
  query: string,
) {
  const included = new Set<string>();
  for (const object of byId.values()) {
    if (!object.name.toLowerCase().includes(query)) continue;
    for (
      let row: SceneObject | undefined = object;
      row && !included.has(row.id);
      row = row.parent_id === null ? undefined : byId.get(row.parent_id)
    )
      included.add(row.id);
  }
  return [...byId.values()].filter((object) => included.has(object.id));
}
