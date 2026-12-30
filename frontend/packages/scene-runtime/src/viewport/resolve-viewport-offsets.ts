import type {
  TimelinePresentationProperties,
  TimelinePresentedFrame,
} from "@camera-path/types/timeline-presentation";
import type { ViewportTimelineSource } from "./viewport-timeline-frame";

export type ViewportOffsets = ReadonlyMap<
  string,
  TimelinePresentationProperties["worldOffset"]
>;

export type RadialDirections = ReadonlyMap<string, ViewportOffsets>;

/** Flatten the saved graph into world offsets for each native placement. */
export function resolveViewportOffsets(
  objects: ViewportTimelineSource["objects"],
  frame: TimelinePresentedFrame,
  radialDirections?: RadialDirections,
): ViewportOffsets {
  const byId = new Map(objects.map((object) => [object.id, object]));
  const offsets = new Map<
    string,
    TimelinePresentationProperties["worldOffset"]
  >();
  for (const object of objects) {
    let x = 0;
    let y = 0;
    let z = 0;
    const seen = new Set<string>();
    for (
      let cursor: typeof object | undefined = object;
      cursor && !seen.has(cursor.id);
      cursor =
        cursor.parent_id === null ? undefined : byId.get(cursor.parent_id)
    ) {
      seen.add(cursor.id);
      const value = (cursor.group ? frame.groups : frame.placements).get(
        cursor.id,
      )?.worldOffset;
      if (value) {
        x += value[0];
        y += value[1];
        z += value[2];
      }
    }
    for (const [group, directions] of radialDirections ?? []) {
      const direction = directions.get(object.id);
      const spread = frame.groups.get(group)?.radialSpreadMetres;
      if (direction && spread) {
        x += direction[0] * spread;
        y += direction[1] * spread;
        z += direction[2] * spread;
      }
    }
    if ((x || y || z) && [x, y, z].every(Number.isFinite))
      offsets.set(object.id, [x, y, z]);
  }
  return offsets;
}
