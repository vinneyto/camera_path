import { MathUtils, type PerspectiveCamera, type Vector3 } from "three";

export function applyCameraViewOffset(
  camera: PerspectiveCamera,
  viewportWidth: number,
  viewportHeight: number,
  bottomInset: number,
  focus?: {
    position: Vector3;
    top: number;
    bottom: number;
    markerHalfHeight: number;
  },
) {
  if (viewportWidth <= 0 || viewportHeight <= 0) {
    if (camera.view?.enabled) camera.clearViewOffset();
    return;
  }

  const clampedBottomInset = Math.min(Math.max(bottomInset, 0), viewportHeight);
  let offset = clampedBottomInset / 2;
  if (focus) {
    const top = Math.max(0, focus.top);
    const bottom = Math.min(viewportHeight - clampedBottomInset, focus.bottom);
    if (bottom > top) {
      camera.updateWorldMatrix(true, false);
      const { x, y, z } = focus.position;
      const m = camera.matrixWorldInverse.elements;
      const cameraY = m[1] * x + m[5] * y + m[9] * z + m[13];
      const depth = -(m[2] * x + m[6] * y + m[10] * z + m[14]);
      if (depth >= camera.near && depth <= camera.far) {
        // Start from the symmetric lens, then apply only the timeline offset
        // for the coverage test. The previous comment offset must not feed back.
        const slope =
          Math.tan(MathUtils.degToRad(camera.fov) / 2) / camera.zoom;
        const pinY = ((1 - cameraY / (depth * slope)) * viewportHeight) / 2;
        const baselineY = pinY - offset;
        if (
          baselineY - focus.markerHalfHeight < top ||
          baselineY + focus.markerHalfHeight > bottom
        ) {
          offset = pinY - (top + bottom) / 2;
        }
      }
    }
  }
  if (!offset) {
    if (camera.view?.enabled) camera.clearViewOffset();
    return;
  }
  const view = camera.view;
  if (
    view?.enabled &&
    view.fullWidth === viewportWidth &&
    view.fullHeight === viewportHeight &&
    view.offsetX === 0 &&
    view.offsetY === offset &&
    view.width === viewportWidth &&
    view.height === viewportHeight
  )
    return;
  camera.setViewOffset(
    viewportWidth,
    viewportHeight,
    0,
    offset,
    viewportWidth,
    viewportHeight,
  );
}
