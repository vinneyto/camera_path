import { MathUtils, type PerspectiveCamera, type Vector3 } from "three";

const desktopCorrected = new WeakSet<PerspectiveCamera>();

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
  const restoreBaseline = desktopCorrected.delete(camera);
  if (viewportWidth <= 0 || viewportHeight <= 0) {
    if (camera.view?.enabled) camera.clearViewOffset();
    else if (restoreBaseline) camera.updateProjectionMatrix();
    return;
  }

  const clampedBottomInset = Math.min(Math.max(bottomInset, 0), viewportHeight);
  let offsetY = clampedBottomInset / 2;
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
  // The timeline and mobile sheet own the lens view. Rebuild that baseline
  // before measuring desktop overlap, never using a previous X correction.
  const view = camera.view;
  if (!offsetY) {
    if (view?.enabled) camera.clearViewOffset();
    else if (restoreBaseline) camera.updateProjectionMatrix();
  } else if (
    !view?.enabled ||
    view.fullWidth !== viewportWidth ||
    view.fullHeight !== viewportHeight ||
    view.offsetX !== 0 ||
    view.offsetY !== offsetY ||
    view.width !== viewportWidth ||
    view.height !== viewportHeight
  ) {
    camera.setViewOffset(
      viewportWidth,
      viewportHeight,
      0,
      offsetY,
      viewportWidth,
      viewportHeight,
    );
  } else if (restoreBaseline) {
    camera.updateProjectionMatrix();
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
        const p = camera.projectionMatrix.elements;
        const pinX =
          ((1 + (p[0] * cameraX) / depth - p[8]) * viewportWidth) / 2;
        const pinY =
          ((1 - (p[5] * cameraY) / depth + p[9]) * viewportHeight) / 2;
        if (
          pinX + panel.markerHalfWidth > left &&
          pinX - panel.markerHalfWidth < right &&
          pinY + panel.markerHalfHeight > top &&
          pinY - panel.markerHalfHeight < bottom
        ) {
          const targetX = (right + viewportWidth) / 2;
          // A perspective camera has clip.w = -view.z. Changing this one
          // coefficient translates NDC X without changing the lens or pose.
          p[8] -= (2 * (targetX - pinX)) / viewportWidth;
          camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
          desktopCorrected.add(camera);
        }
      }
    }
  }
}
