import type { Vec3 } from "@camera-path/types/project";

export function isEditorPoint(value: unknown): value is Vec3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    [value[0], value[1], value[2]].every(
      (axis: unknown) =>
        typeof axis === "number" &&
        Number.isFinite(axis) &&
        Math.abs(axis) <= 1e9,
    )
  );
}
