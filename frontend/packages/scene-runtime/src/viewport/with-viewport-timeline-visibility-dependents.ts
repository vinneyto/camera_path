import type { Material, Object3D, Scene } from "three";

/** Flattened render nodes that inherit visibility but are not timeline targets or picks. */
export const viewportTimelineVisibilityDependents = new WeakMap<
  Object3D,
  | {
      id: string;
      authoredVisible: boolean;
      badge?: (visible: boolean, opacity: number) => void;
      opacityMaterial?: Material;
    }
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
  opacity?: ReadonlyMap<string, number>,
) {
  if (!visibility) {
    draw();
    return;
  }
  const original = new Map<Object3D, boolean>();
  const authoredOpacity = new Map<Material, number>();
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
      if (binding.id !== undefined && binding.opacityMaterial) {
        const factor = opacity?.get(binding.id);
        if (factor !== undefined) {
          const material = binding.opacityMaterial;
          authoredOpacity.set(material, material.opacity);
          material.opacity *= factor;
        }
      }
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
    for (const [material, value] of authoredOpacity) material.opacity = value;
  }
}
