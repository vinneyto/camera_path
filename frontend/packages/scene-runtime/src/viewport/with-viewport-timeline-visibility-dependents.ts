import type { Object3D, Scene } from "three";

/** Flattened render nodes that inherit visibility but are not timeline targets or picks. */
export const viewportTimelineVisibilityDependents = new WeakMap<
  Object3D,
  { id: string; authoredVisible: boolean }
>();

/** Run only around the admitted renderer draw; do not affect native model readiness. */
export function withViewportTimelineVisibilityDependents(
  scene: Scene,
  visibility: ReadonlyMap<string, boolean> | undefined,
  draw: () => void,
) {
  if (!visibility) {
    draw();
    return;
  }
  const original = new Map<Object3D, boolean>();
  try {
    scene.traverse((object) => {
      const binding = viewportTimelineVisibilityDependents.get(object);
      // Respect any visibility change by another owner.
      if (!binding || object.visible !== binding.authoredVisible) return;
      const visible = visibility.get(binding.id);
      if (visible === undefined || visible === object.visible) return;
      original.set(object, object.visible);
      object.visible = visible;
    });
    draw();
  } finally {
    for (const [object, visible] of original) object.visible = visible;
  }
}
