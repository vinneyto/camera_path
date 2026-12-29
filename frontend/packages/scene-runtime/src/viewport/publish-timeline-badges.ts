import type { Scene } from "three";
import { viewportTimelineVisibilityDependents } from "./with-viewport-timeline-visibility-dependents";

export function publishTimelineBadges(
  scene: Scene,
  visibility?: ReadonlyMap<string, boolean>,
) {
  scene.traverse((object) => {
    const binding = viewportTimelineVisibilityDependents.get(object);
    if (binding?.id !== undefined)
      binding.badge?.(visibility?.get(binding.id) ?? binding.authoredVisible);
  });
}
