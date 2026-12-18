import { Matrix4 } from "three";
import type { ViewerCamera } from "./agent-viewer-api";

export function validateViewerCamera(value: ViewerCamera): ViewerCamera {
  if (
    !value ||
    !["zero_to_one", "minus_one_to_one"].includes(value.ndcDepth) ||
    ![value.view, value.projection].every(
      (array) =>
        Array.isArray(array) &&
        array.length === 16 &&
        array.every(Number.isFinite) &&
        Number.isFinite(new Matrix4().fromArray(array).determinant()) &&
        new Matrix4().fromArray(array).determinant() !== 0 &&
        new Matrix4().fromArray(array).invert().elements.every(Number.isFinite),
    )
  ) {
    throw new Error(
      "Invalid camera: expected finite invertible column-major matrices and NDC depth convention.",
    );
  }
  return {
    view: [...value.view],
    projection: [...value.projection],
    ndcDepth: value.ndcDepth,
  };
}
