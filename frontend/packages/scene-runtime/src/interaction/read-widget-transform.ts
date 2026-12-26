import type { SceneObjectTransform } from "@camera-path/types/scene-object-transform";
import type { SceneWidgetMode } from "@camera-path/types/editor-state";
import { Matrix4, Quaternion, Vector3, type Object3D } from "three";
import { TRANSFORM_EPSILON } from "./constants";
import { getWidgetWorldRotation } from "./get-widget-world-rotation";
import type { WidgetPose } from "./widget-types";

/** Read the edited local pose without decomposing the authored basis. */
export function readWidgetTransform(
  proxy: Object3D,
  pose: WidgetPose,
  mode: SceneWidgetMode,
): SceneObjectTransform {
  const { transform, parentMatrix, parentRotation } = pose;
  const authored =
    transform.local_matrix && new Matrix4().fromArray(transform.local_matrix);
  const origin = authored
    ? new Vector3().setFromMatrixPosition(authored)
    : new Vector3(...transform.position);
  const parentBasis = parentMatrix.clone().setPosition(0, 0, 0);
  if (mode === "position") {
    if (!authored)
      return {
        ...transform,
        position: proxy.position
          .clone()
          .applyMatrix4(parentMatrix.clone().invert())
          .toArray(),
      };
    // Map the displacement, not the absolute point, back to local coordinates.
    // Keep the original affine basis entries bit-for-bit.
    const start = origin.clone().applyMatrix4(parentMatrix);
    origin.add(
      proxy.position.clone().sub(start).applyMatrix4(parentBasis.invert()),
    );
    return {
      ...transform,
      position: origin.toArray(),
      local_matrix: Array.from(authored.setPosition(origin).elements),
    };
  }

  const rotation = new Quaternion(...transform.quaternion);
  const start = getWidgetWorldRotation(pose);
  const delta = proxy.quaternion.clone().multiply(start.invert()).normalize();
  if (Math.hypot(delta.x, delta.y, delta.z) <= 8 * Number.EPSILON)
    return transform;

  const zero = new Vector3();
  const scale = new Vector3(...transform.scale);
  const localBasis = authored
    ? authored.setPosition(zero)
    : new Matrix4().compose(zero, rotation, scale);
  const intended = localBasis
    .premultiply(parentBasis)
    .premultiply(new Matrix4().makeRotationFromQuaternion(delta));

  if (!authored) {
    const quaternion = parentRotation
      .clone()
      .invert()
      .multiply(proxy.quaternion)
      .normalize();
    const legacy = parentBasis
      .clone()
      .multiply(new Matrix4().compose(zero, quaternion, scale));
    // Keep TRS only if it preserves every world basis vector (up to rounding).
    // The proxy quaternion defines the gizmo axes, not the authored basis.
    const matches = [0, 1, 2].every((index) => {
      const target = new Vector3().setFromMatrixColumn(intended, index);
      const error = new Vector3()
        .setFromMatrixColumn(legacy, index)
        .sub(target);
      return (
        Math.hypot(error.x, error.y, error.z) <=
        64 * Number.EPSILON * Math.hypot(target.x, target.y, target.z)
      );
    });
    if (matches) return { ...transform, quaternion: quaternion.toArray() };
    // Apply the legacy quaternion dead zone before promoting TRS to a matrix.
    // For unit quaternions the delta's scalar is the dot of the two poses.
    if (1 - Math.abs(delta.w) <= TRANSFORM_EPSILON) return transform;
  }

  return {
    ...transform,
    position: origin.toArray(),
    local_matrix: Array.from(
      intended.premultiply(parentBasis.invert()).setPosition(origin).elements,
    ),
  };
}
