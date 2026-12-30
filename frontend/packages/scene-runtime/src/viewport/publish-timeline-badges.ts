import type { Scene } from "three";
import { viewportTimelineVisibilityDependents } from "./with-viewport-timeline-visibility-dependents";

const presentedVisibility = new WeakMap<Scene, ReadonlyMap<string, boolean>>();

export function readTimelineBadgeVisibility(
  scene: Scene,
  id: string,
  authoredVisible: boolean,
) {
  return presentedVisibility.get(scene)?.get(id) ?? authoredVisible;
}

export function publishTimelineBadges(
  scene: Scene,
  visibility?: ReadonlyMap<string, boolean>,
) {
  if (visibility) presentedVisibility.set(scene, visibility);
  else presentedVisibility.delete(scene);
  scene.traverse((object) => {
    const binding = viewportTimelineVisibilityDependents.get(object);
    if (binding?.id !== undefined)
      binding.badge?.(visibility?.get(binding.id) ?? binding.authoredVisible);
  });
}
