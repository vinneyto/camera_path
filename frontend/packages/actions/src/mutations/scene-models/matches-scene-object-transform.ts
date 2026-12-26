import type { SceneObjectTransform } from "@camera-path/types/scene-object-transform";

export function matchesSceneObjectTransform(
  actual: SceneObjectTransform,
  expected: SceneObjectTransform,
) {
  if (actual.local_matrix || expected.local_matrix)
    return Boolean(
      actual.local_matrix &&
      expected.local_matrix &&
      actual.local_matrix.every((value, i) =>
        Object.is(value, expected.local_matrix![i]),
      ),
    );
  return (
    actual.position.every((v, i) => v === expected.position[i]) &&
    actual.scale.every((v, i) => v === expected.scale[i]) &&
    // The server normalizes quaternions; the two signs encode the same rotation.
    (actual.quaternion.every(
      (v, i) => Math.abs(v - expected.quaternion[i]) < 1e-12,
    ) ||
      actual.quaternion.every(
        (v, i) => Math.abs(v + expected.quaternion[i]) < 1e-12,
      ))
  );
}
