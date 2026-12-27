import type { Matrix4, Vector3 } from "three";

export function offsetWorldMatrix(matrix: Matrix4, offset?: Vector3): Matrix4 {
  if (!offset) return matrix;
  const e = matrix.elements;
  // Preserve every affine basis coefficient, including shear and reflections.
  return matrix
    .clone()
    .setPosition(e[12] + offset.x, e[13] + offset.y, e[14] + offset.z);
}
