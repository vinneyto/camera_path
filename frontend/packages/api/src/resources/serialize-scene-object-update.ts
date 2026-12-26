import type { SceneObjectUpdate } from "@camera-path/types/api";

/** JSON.stringify erases -0. Preserve authored numeric values on affine rows. */
export function serializeSceneObjectUpdate(changes: SceneObjectUpdate): string {
  const { local_matrix, ...rest } = changes;
  if (!local_matrix) return JSON.stringify(changes);
  const ordinary = JSON.stringify(rest);
  const matrix = local_matrix.map((value) =>
    Object.is(value, -0) ? "-0.0" : JSON.stringify(value),
  );
  return `${ordinary.slice(0, -1)}${ordinary.length > 2 ? "," : ""}"local_matrix":[${matrix.join(",")}]}`;
}
