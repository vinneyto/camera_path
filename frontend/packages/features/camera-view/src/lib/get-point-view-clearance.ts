import type { Vec3 } from "@camera-path/types/project";
import { Vector3, type PerspectiveCamera } from "three";

const MARKER_CLEARANCE_PX = 26;

export function getPointViewClearance(
  camera: PerspectiveCamera,
  position: Vec3,
  viewportHeight: number,
  timelineInset: number,
  sheetTop: number,
) {
  if (viewportHeight <= 0) return 0;
  camera.updateWorldMatrix(true, false);
  const projected = new Vector3(...position).project(camera);
  if (Math.abs(projected.x) > 1 || Math.abs(projected.z) > 1) return 0;

  const previousShift = camera.view?.enabled ? camera.view.offsetY : 0;
  const timelineShift =
    Math.min(Math.max(0, timelineInset), viewportHeight) / 2;
  const yAtTimelineOffset =
    ((1 - projected.y) / 2) * viewportHeight + previousShift - timelineShift;
  return Math.max(
    0,
    yAtTimelineOffset +
      MARKER_CLEARANCE_PX -
      Math.max(sheetTop, MARKER_CLEARANCE_PX),
  );
}
