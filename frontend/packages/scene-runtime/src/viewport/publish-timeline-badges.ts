import type { Scene } from "three";
import { viewportTimelineVisibilityDependents } from "./with-viewport-timeline-visibility-dependents";

const presentedBadges = new WeakMap<
  Scene,
  {
    visibility?: ReadonlyMap<string, boolean>;
    opacity?: ReadonlyMap<string, number>;
  }
>();

export function readTimelineBadgePresentation(
  scene: Scene,
  id: string,
  authoredVisible: boolean,
) {
  const sample = presentedBadges.get(scene);
  return [
    sample?.visibility?.get(id) ?? authoredVisible,
    sample?.opacity?.get(id) ?? 1,
  ] as const;
}

export function publishTimelineBadges(
  scene: Scene,
  visibility?: ReadonlyMap<string, boolean>,
  opacity?: ReadonlyMap<string, number>,
) {
  if (visibility || opacity)
    presentedBadges.set(scene, { visibility, opacity });
  else presentedBadges.delete(scene);
  scene.traverse((object) => {
    const binding = viewportTimelineVisibilityDependents.get(object);
    if (binding?.id !== undefined)
      binding.badge?.(
        visibility?.get(binding.id) ?? binding.authoredVisible,
        opacity?.get(binding.id) ?? 1,
      );
  });
}
