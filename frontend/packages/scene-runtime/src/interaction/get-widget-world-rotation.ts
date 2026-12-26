import { Matrix4, Quaternion, Vector3 } from "three";
import type { WidgetPose } from "./widget-types";

export function getWidgetWorldRotation({
  transform,
  parentMatrix,
  parentRotation,
}: WidgetPose): Quaternion {
  if (transform.local_matrix) {
    const world = new Matrix4()
      .fromArray(transform.local_matrix)
      .premultiply(parentMatrix);
    // TransformControls needs a proper, unit-scale frame, not the sheared
    // render basis. Keep X, orthogonalize Y, and derive Z so the frame is
    // right-handed even for a reflection. A world turn rotates this frame
    // with the affine basis, including on an independent saved-scene read.
    const x = unit(new Vector3().setFromMatrixColumn(world, 0));
    const y = unit(new Vector3().setFromMatrixColumn(world, 1));
    if (x && y) {
      const z = unit(new Vector3().crossVectors(x, y));
      if (z)
        return new Quaternion()
          .setFromRotationMatrix(world.makeBasis(x, y.crossVectors(z, x), z))
          .normalize();
    }
  }
  return parentRotation
    .clone()
    .multiply(new Quaternion(...transform.quaternion))
    .normalize();

  function unit(vector: Vector3) {
    const max = Math.max(
      Math.abs(vector.x),
      Math.abs(vector.y),
      Math.abs(vector.z),
    );
    if (!(max > 0) || !Number.isFinite(max)) return null;
    return vector
      .set(vector.x / max, vector.y / max, vector.z / max)
      .normalize();
  }
}
