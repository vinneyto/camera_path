import type { Matrix4, Vector3 } from "three";
import { mapGroupPresentationPoint } from "./map-group-presentation-point";

export function offsetWorldMatrix(matrix: Matrix4, offset?: Vector3): Matrix4 {
  if (!offset) return matrix;
  const e = matrix.elements;
  // Preserve every affine basis coefficient, including shear and reflections.
  return matrix
    .clone()
    .setPosition(...mapGroupPresentationPoint([e[12], e[13], e[14]], offset));
}
