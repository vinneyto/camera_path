import type { TimelinePresentedFrame } from "@camera-path/types/timeline-presentation";
import type { ViewportTimelineSource } from "./viewport-timeline-frame";

/** Resolve every placement through the sampled parents, not their authored visibility. */
export function resolveViewportTimelineVisibility(
  objects: ViewportTimelineSource["objects"],
  frame?: Pick<TimelinePresentedFrame, "groups" | "placements">,
) {
  const byId = new Map(objects.map((object) => [object.id, object]));
  const resolved = new Map<string, boolean>();
  for (const object of objects) {
    const branch = [];
    const seen = new Set<string>();
    let cursor: typeof object | undefined = object;
    while (cursor && !resolved.has(cursor.id) && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      branch.push(cursor);
      cursor =
        cursor.parent_id === null ? undefined : byId.get(cursor.parent_id);
    }
    let visible = cursor
      ? (resolved.get(cursor.id) ?? false)
      : branch.at(-1)?.parent_id === null;
    for (const entry of branch.reverse()) {
      const override = (entry.group ? frame?.groups : frame?.placements)?.get(
        entry.id,
      )?.visible;
      visible = visible && (override ?? entry.visible);
      resolved.set(entry.id, visible);
    }
  }
  return resolved;
}
