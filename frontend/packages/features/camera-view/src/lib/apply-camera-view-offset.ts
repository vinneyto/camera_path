import type { DesktopCommentPanelSide } from "@camera-path/types/editor-state";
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
    side: DesktopCommentPanelSide;
    left: number;
    right: number;
    top: number;
    bottom: number;
    markerHalfWidth: number;
    markerHalfHeight: number;
    alwaysReframe?: boolean;
  },
) {
  if (viewportWidth <= 0 || viewportHeight <= 0) {
    if (camera.view?.enabled) camera.clearViewOffset();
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
  // Measure desktop framing in the unshifted lens with only the timeline
  // offset. Neither the previous view offset nor a previous camera matrix
  // participates in this calculation, so repeated frames cannot oscillate.
  let offsetX = 0;
  if (panel && !focus) {
    const left = Math.max(0, panel.left);
    const right = Math.min(viewportWidth, panel.right);
    const top = Math.max(0, panel.top);
    const visibleBottom = viewportHeight - clampedBottomInset;
    const bottom = Math.min(visibleBottom, panel.bottom);
    const freeLeft = panel.side === "left" ? right : 0;
    const freeRight = panel.side === "left" ? viewportWidth : left;
    if (
      right > left &&
      bottom > top &&
      freeRight - freeLeft >= panel.markerHalfWidth * 2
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
        // setViewOffset uses the full viewport aspect. Three's film offset
        // shifts the left frustum plane by near * filmOffset / filmWidth.
        const aspect = viewportWidth / viewportHeight;
        const filmWidth = camera.filmGauge * Math.min(aspect, 1);
        const pinX =
          ((1 +
            (cameraX / depth - camera.filmOffset / filmWidth) /
              (slope * aspect)) *
            viewportWidth) /
          2;
        const pinY =
          ((1 - cameraY / (depth * slope)) * viewportHeight) / 2 - offsetY;
        const covered =
          pinX + panel.markerHalfWidth > left &&
          pinX - panel.markerHalfWidth < right &&
          pinY + panel.markerHalfHeight > top &&
          pinY - panel.markerHalfHeight < bottom;
        if (
          Number.isFinite(pinX) &&
          Number.isFinite(pinY) &&
          // Horizontal framing cannot repair vertical clipping, but it can
          // uncover a partially visible glyph. Reject only wholly invisible
          // points; do not demand that the full height fits above the timeline.
          pinX + panel.markerHalfWidth > 0 &&
          pinX - panel.markerHalfWidth < viewportWidth &&
          pinY + panel.markerHalfHeight > 0 &&
          pinY - panel.markerHalfHeight < visibleBottom &&
          (covered || panel.alwaysReframe)
        ) {
          const targetX = (freeLeft + freeRight) / 2;
          const correction = pinX - targetX;
          // A positive view offset moves the projected point to the left.
          if (Math.abs(correction) > 1e-6) offsetX = correction;
        }
      }
    }
  }

  // This is the single projection owner. Set both offsets at once with a
  // full-size render window; Three updates the projection and inverse.
  const view = camera.view;
  if (!offsetX && !offsetY) {
    if (view?.enabled) camera.clearViewOffset();
  } else if (
    !view?.enabled ||
    view.fullWidth !== viewportWidth ||
    view.fullHeight !== viewportHeight ||
    view.offsetX !== offsetX ||
    view.offsetY !== offsetY ||
    view.width !== viewportWidth ||
    view.height !== viewportHeight ||
    camera.aspect !== viewportWidth / viewportHeight
  ) {
    camera.setViewOffset(
      viewportWidth,
      viewportHeight,
      offsetX,
      offsetY,
      viewportWidth,
      viewportHeight,
    );
  }
}
