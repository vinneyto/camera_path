import type { TimelinePresentedFrame } from "@camera-path/types/timeline-presentation";
import type { ViewportTimelineSource } from "./viewport-timeline-frame";

/** Nested effects multiply. Gaussian placements never inherit mesh opacity. */
export function resolveViewportOpacity(
  objects: ViewportTimelineSource["objects"],
  frame: TimelinePresentedFrame,
) {
  const byId = new Map(objects.map((object) => [object.id, object]));
  const factors = new Map<string, number>();
  for (const object of objects) {
    if (!object.mesh) continue;
    let factor = frame.placements.get(object.id)?.opacityFactor ?? 1;
    const seen = new Set<string>();
    let parentId = object.parent_id;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      factor *= frame.groups.get(parentId)?.opacityFactor ?? 1;
      parentId = byId.get(parentId)?.parent_id ?? null;
    }
    if (factor !== 1) factors.set(object.id, factor);
  }
  return factors;
}
