import type { Object3D, OrthographicCamera, PerspectiveCamera } from "three";

interface ViewportPickPresentation {
  camera: OrthographicCamera | PerspectiveCamera;
  /** A gesture started under a different binding epoch cannot reuse a native hit. */
  epoch: object;
  isCurrent: () => boolean;
  includes: (object: Object3D) => boolean;
}

const presented = new WeakMap<Object3D, ViewportPickPresentation>();
const scopedVisibility = new WeakSet<Object3D>();

/** A mounted override may have pick handlers on authored-hidden geometry. */
export function connectViewportPickVisibility(scene: Object3D) {
  scopedVisibility.add(scene);
  return () => {
    scopedVisibility.delete(scene);
  };
}

export function usesViewportPickVisibility(scene: Object3D) {
  return scopedVisibility.has(scene) || presented.has(scene);
}

/** Only the viewport draw owner installs an admitted pick presentation. */
export function setViewportPickPresentation(
  scene: Object3D,
  presentation: ViewportPickPresentation | undefined,
) {
  if (presentation) presented.set(scene, presentation);
  else presented.delete(scene);
}

export function readViewportPickPresentation(scene: Object3D) {
  return presented.get(scene);
}

/** Unlike Three's Raycaster this respects ancestor visibility. */
export function isViewportPickVisible(scene: Object3D, object: Object3D) {
  const presentation = presented.get(scene);
  if (presentation) return presentation.includes(object);
  for (let cursor: Object3D | null = object; cursor; cursor = cursor.parent) {
    if (!cursor.visible) return false;
    if (cursor === scene) return true;
  }
  return false;
}
