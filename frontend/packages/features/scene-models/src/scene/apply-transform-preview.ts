import type { SceneObjectTransform } from "@camera-path/types/scene-object-transform";

export function applyTransformPreview(
  current: SceneObjectTransform,
  changes: Partial<SceneObjectTransform>,
): SceneObjectTransform {
  if (
    !changes ||
    typeof changes !== "object" ||
    Array.isArray(changes) ||
    Object.keys(changes).some(
      (key) => key !== "position" && key !== "quaternion" && key !== "scale",
    )
  )
    throw new TypeError(
      "Only position, quaternion and scale can be previewed.",
    );
  const {
    position = current.position,
    quaternion = current.quaternion,
    scale = current.scale,
  } = changes;
  const valid = (value: unknown, length: number): value is number[] =>
    Array.isArray(value) &&
    value.length === length &&
    [...value].every(Number.isFinite);
  if (
    !valid(position, 3) ||
    !valid(quaternion, 4) ||
    !valid(scale, 3) ||
    scale.some((v) => v <= 0)
  )
    throw new TypeError(
      "Expected finite position, quaternion and positive scale tuples.",
    );
  const largest = Math.max(...quaternion.map(Math.abs));
  if (largest === 0) throw new TypeError("Expected a nonzero quaternion.");
  const scaled = quaternion.map((v) => v / largest);
  const norm = Math.hypot(...scaled);
  return {
    position: [...position],
    quaternion: scaled.map(
      (v) => v / norm,
    ) as SceneObjectTransform["quaternion"],
    scale: [...scale],
  };
}
