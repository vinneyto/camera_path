import type { CommentSceneView } from "@camera-path/types/api";
import { Matrix4 } from "three";

/** Text-only metadata records the actual buffer, unlike downscaled screenshot pixels. */
export function isUsableSceneView(view: CommentSceneView): boolean {
  return (
    view.version === 1 &&
    (view.ndc_depth === "minus_one_to_one" ||
      view.ndc_depth === "zero_to_one") &&
    [view.css_width, view.css_height].every(
      (size) => Number.isFinite(size) && size > 0 && size <= 8192,
    ) &&
    [view.raster_width, view.raster_height].every(
      (size) => Number.isInteger(size) && size > 0 && size <= 4096,
    ) &&
    view.raster_width * view.raster_height <= 12_000_000 &&
    [view.view_matrix, view.projection_matrix].every((values) => {
      if (values.length !== 16 || !values.every(Number.isFinite)) return false;
      const matrix = new Matrix4().fromArray(values);
      const determinant = matrix.determinant();
      return (
        Number.isFinite(determinant) &&
        determinant !== 0 &&
        matrix.invert().elements.every(Number.isFinite)
      );
    })
  );
}
