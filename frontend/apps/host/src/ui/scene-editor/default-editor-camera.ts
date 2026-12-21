import type { OrbitCameraPose } from "@camera-path/scene-runtime/viewport/orbit-camera-port";

export const DEFAULT_EDITOR_CAMERA_PROPS: Omit<OrbitCameraPose, "target"> = {
  position: [4, 3, 6],
  fov: 42,
  zoom: 1,
  near: 0.01,
  far: 100,
};

export const DEFAULT_EDITOR_CAMERA: OrbitCameraPose = {
  ...DEFAULT_EDITOR_CAMERA_PROPS,
  target: [0, 0, 0],
};
