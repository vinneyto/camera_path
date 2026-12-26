import type { SceneObject } from "@camera-path/types/api";

export function matchesReviewedScene(
  expected: readonly SceneObject[],
  actual: readonly SceneObject[],
) {
  function same(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a === "number" && typeof b === "number")
      return (
        Math.abs(a - b) <=
        8 *
          Number.EPSILON *
          Math.max(Math.abs(a), Math.abs(b), Number.MIN_VALUE)
      );
    if (Array.isArray(a) && Array.isArray(b))
      return a.length === b.length && a.every((value, i) => same(value, b[i]));
    if (a && b && typeof a === "object" && typeof b === "object") {
      const left = Object.entries(a);
      const right = b as Record<string, unknown>;
      return (
        left.length === Object.keys(right).length &&
        left.every(([key, value]) => same(value, right[key]))
      );
    }
    return false;
  }
  const persistedFields = (object: SceneObject) => ({
    id: object.id,
    project_id: object.project_id,
    parent_id: object.parent_id,
    library_asset_id: object.library_asset_id,
    library_asset_file_id: object.library_asset_file_id,
    sort_order: object.sort_order,
    visible: object.visible,
    name: object.name,
    format: object.format,
    light: object.light ?? null,
    skybox: object.skybox ?? false,
    group: object.group ?? false,
    local_matrix: object.local_matrix ?? null,
    primitive: object.primitive
      ? (JSON.parse(object.primitive) as unknown)
      : null,
    position: object.position,
    quaternion: object.quaternion,
    scale: object.scale,
  });
  return same(expected.map(persistedFields), actual.map(persistedFields));
}
