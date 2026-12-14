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
  panel?: {
    position: Vector3;
    left: number;
    right: number;
    top: number;
    bottom: number;
    markerHalfWidth: number;
    markerHalfHeight: number;
  },
) {
  if (viewportWidth <= 0 || viewportHeight <= 0) {
    if (camera.view?.enabled) camera.clearViewOffset();
    return;
  }

  const clampedBottomInset = Math.min(Math.max(bottomInset, 0), viewportHeight);
  let offsetY = clampedBottomInset / 2;
  let offsetX = 0;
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
        const baselineY = pinY - offsetY;
        if (
          baselineY - focus.markerHalfHeight < top ||
          baselineY + focus.markerHalfHeight > bottom
        ) {
          offsetY = pinY - (top + bottom) / 2;
        }
      }
    }
  }
  if (panel) {
    const left = Math.max(0, panel.left);
    const right = Math.min(viewportWidth, panel.right);
    const top = Math.max(0, panel.top);
    const bottom = Math.min(viewportHeight - clampedBottomInset, panel.bottom);
    if (
      right > left &&
      bottom > top &&
      viewportWidth - right >= panel.markerHalfWidth * 2
    ) {
      camera.updateWorldMatrix(true, false);
      const { x, y, z } = panel.position;
      const m = camera.matrixWorldInverse.elements;
      const depth = -(m[2] * x + m[6] * y + m[10] * z + m[14]);
      if (depth >= camera.near && depth <= camera.far) {
        const cameraX = m[0] * x + m[4] * y + m[8] * z + m[12];
        const cameraY = m[1] * x + m[5] * y + m[9] * z + m[13];
        const slope =
          Math.tan(MathUtils.degToRad(camera.fov) / 2) / camera.zoom;
        // Full-viewport lens with the timeline offset only, never last frame's X correction.
        const skew = camera.filmOffset / camera.getFilmWidth();
        const pinX =
          (viewportWidth +
            ((cameraX / depth - skew) / slope) * viewportHeight) /
          2;
        const pinY =
          ((1 - cameraY / (depth * slope)) * viewportHeight) / 2 -
          clampedBottomInset / 2;
        if (
          pinX + panel.markerHalfWidth > left &&
          pinX - panel.markerHalfWidth < right &&
          pinY + panel.markerHalfHeight > top &&
          pinY - panel.markerHalfHeight < bottom
        )
          offsetX = pinX - (right + viewportWidth) / 2;
      }
    }
  }
  if (!offsetX && !offsetY) {
    if (camera.view?.enabled) camera.clearViewOffset();
    return;
  }
  const view = camera.view;
  if (
    view?.enabled &&
    view.fullWidth === viewportWidth &&
    view.fullHeight === viewportHeight &&
    view.offsetX === offsetX &&
    view.offsetY === offsetY &&
    view.width === viewportWidth &&
    view.height === viewportHeight
  )
    return;
  camera.setViewOffset(
    viewportWidth,
    viewportHeight,
    offsetX,
    offsetY,
    viewportWidth,
    viewportHeight,
  );
}
