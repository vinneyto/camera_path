import type { OrbitCameraPose } from "@camera-path/scene-runtime/viewport/orbit-camera-port";
import { isEditorPoint } from "./is-editor-point";

export function validateEditorCamera(pose: OrbitCameraPose) {
  if (!pose || !isEditorPoint(pose.position) || !isEditorPoint(pose.target)) {
    throw new TypeError("Invalid orbit camera position or target.");
  }
  const [dx, dy, dz] = pose.position.map((value, i) => value - pose.target[i]);
  const distance = Math.hypot(dx, dy, dz);
  // OrbitControls makes its polar angles safe and clamps to minDistance.
  // Reject inputs it would silently move, including a vertical sightline.
  if (
    distance < 0.001 ||
    Math.hypot(dx, dz) / distance < 1e-5 ||
    ![pose.fov, pose.zoom, pose.near, pose.far].every(Number.isFinite) ||
    pose.fov < 0.1 ||
    pose.fov > 179 ||
    pose.zoom < 0.0001 ||
    pose.zoom > 10_000 ||
    pose.near < 0.000001 ||
    pose.far <= pose.near ||
    pose.far > 1e12
  ) {
    throw new RangeError("Invalid orbit camera direction or lens.");
  }
}
