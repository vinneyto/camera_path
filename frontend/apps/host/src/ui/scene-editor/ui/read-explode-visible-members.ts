import type { SceneObject } from "@camera-path/types/api";
import type { TimelineVisibilityTrack } from "@camera-path/trajectory-math/lib/sample-visibility-track";

type Span = readonly [start: number, end: number];

/** Stable layout membership: a placement and its ancestors can all be shown at the same authored time. */
export function readExplodeVisibleMembers(
  objects: readonly SceneObject[],
  tracks: readonly TimelineVisibilityTrack[],
  duration: number,
): ReadonlySet<string> {
  const keysById = new Map(
    tracks
      .filter(
        ({ enabled, target }) =>
          enabled && (target.kind === "placement" || target.kind === "group"),
      )
      .map(({ target, keys }) => [
        target.id,
        keys.filter((key) => key.time_seconds <= duration),
      ]),
  );
  const children = new Map<string | null, SceneObject[]>();
  for (const object of objects) {
    const siblings = children.get(object.parent_id);
    if (siblings) siblings.push(object);
    else children.set(object.parent_id, [object]);
  }

  // Spans include their start but not their end. Infinity leaves room for a
  // Show exactly at the duration endpoint, the last reachable authored time.
  const pending: [SceneObject, readonly Span[]][] = (
    children.get(null) ?? []
  ).map((root) => [root, [[0, Infinity]]]);
  const members = new Set<string>();
  while (pending.length) {
    const [object, parentSpans] = pending.pop()!;
    const keys = keysById.get(object.id);
    let visible = object.visible;
    let spans = parentSpans;
    if (keys?.length) {
      const intersection: Span[] = [];
      let i = 0;
      for (const [start, end] of parentSpans) {
        let left = start;
        while (i < keys.length && keys[i].time_seconds <= start)
          visible = keys[i++].value;
        while (i < keys.length && keys[i].time_seconds < end) {
          const { value, time_seconds: seconds } = keys[i++];
          if (value === visible) continue;
          if (visible) intersection.push([left, seconds]);
          left = seconds;
          visible = value;
        }
        if (visible) intersection.push([left, end]);
      }
      spans = intersection;
    } else if (!visible) continue;
    if (!spans.length) continue;
    members.add(object.id);
    for (const child of children.get(object.id) ?? [])
      pending.push([child, spans]);
  }
  return members;
}
