import type { OrbitCameraPose } from "@camera-path/scene-runtime/viewport/orbit-camera-port";
import { isEditorPoint } from "./is-editor-point";

export function validateEditorCamera(pose: OrbitCameraPose) {
  function point(value: unknown): OrbitCameraPose["position"] {
    if (Array.isArray(value) && value.length === 3) {
      const xyz = [value[0], value[1], value[2]];
      if (isEditorPoint(xyz)) return xyz;
    }
    throw new TypeError("Invalid orbit camera position or target.");
  }
  // Read each caller field and array coordinate once; never pass caller-owned
  // objects, getters or iterators on to the camera owner.
  const position = point(pose?.position);
  const target = point(pose?.target);
  const { fov, zoom, near, far } = pose;
  const [dx, dy, dz] = position.map((value, i) => value - target[i]);
  const distance = Math.hypot(dx, dy, dz);
  // OrbitControls makes its polar angles safe and clamps to minDistance.
  // Reject inputs it would silently move, including a vertical sightline.
  if (
    distance < 0.001 ||
    Math.hypot(dx, dz) / distance < 1e-5 ||
    ![fov, zoom, near, far].every(Number.isFinite) ||
    fov < 0.1 ||
    fov > 179 ||
    zoom < 0.0001 ||
    zoom > 10_000 ||
    near < 0.000001 ||
    far <= near ||
    far > 1e12
  ) {
    throw new RangeError("Invalid orbit camera direction or lens.");
  }
  return { position, target, fov, zoom, near, far };
}
