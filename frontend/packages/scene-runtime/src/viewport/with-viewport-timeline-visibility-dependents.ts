import type { Object3D, Scene } from "three";

/** Flattened render nodes that inherit visibility but are not timeline targets or picks. */
export const viewportTimelineVisibilityDependents = new WeakMap<
  Object3D,
  | { id: string; authoredVisible: boolean; badge?: (visible: boolean) => void }
  | { id?: undefined; authoredVisible: boolean; lightIds: readonly string[] }
>();

export const viewportTimelineBackgrounds = new WeakMap<
  Scene,
  { id: string; authoredVisible: boolean; apply: (visible: boolean) => void }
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
  const background = viewportTimelineBackgrounds.get(scene);
  try {
    scene.traverse((object) => {
      const binding = viewportTimelineVisibilityDependents.get(object);
      // Respect any visibility change by another owner.
      if (!binding || object.visible !== binding.authoredVisible) return;
      const visible =
        binding.id === undefined
          ? !binding.lightIds.some((id) => visibility.get(id) === true)
          : visibility.get(binding.id);
      if (visible === undefined || visible === object.visible) return;
      original.set(object, object.visible);
      object.visible = visible;
    });
    if (background)
      background.apply(
        visibility.get(background.id) ?? background.authoredVisible,
      );
    draw();
  } finally {
    if (background) background.apply(background.authoredVisible);
    for (const [object, visible] of original) object.visible = visible;
  }
}
