import type { SceneObjectTransform } from "@camera-path/types/scene-object-transform";
import { Quaternion, Vector3 } from "three";
import { TRANSFORM_EPSILON } from "./constants";

export function hasTransformChange(
  before: SceneObjectTransform,
  after: SceneObjectTransform,
) {
  // The widget only produces a promotion after clearing the TRS dead zone.
  if (!before.local_matrix && after.local_matrix) return true;
  if (before.local_matrix && after.local_matrix)
    return before.local_matrix.some(
      (value, i) =>
        Math.abs(value - after.local_matrix![i]) > TRANSFORM_EPSILON,
    );
  return (
    new Vector3(...before.position).distanceTo(new Vector3(...after.position)) >
      TRANSFORM_EPSILON ||
    1 -
      Math.abs(
        new Quaternion(...before.quaternion).dot(
          new Quaternion(...after.quaternion),
        ),
      ) >
      TRANSFORM_EPSILON
  );
}
