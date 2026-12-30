import type {
  TimelinePresentationFrame,
  TimelinePresentationProperties,
  TimelinePresentationSample,
} from "@camera-path/types/timeline-presentation";
import { timelineTargetKey } from "@camera-path/types/timeline-target-key";
import { PresentationTargetMap } from "./presentation-target-map";

/** Combine samples already evaluated for one time. Unowned properties stay absent. */
export function composeTimelinePresentation(
  samples: readonly TimelinePresentationSample[],
): TimelinePresentationFrame {
  const placements = new Map<string, Partial<TimelinePresentationProperties>>();
  const groups = new Map<string, Partial<TimelinePresentationProperties>>();
  for (const { target, property, value } of samples) {
    const targets = target.kind === "group" ? groups : placements;
    const id = timelineTargetKey(target.kind, target.id);
    const current = targets.get(id);
    if (current && Object.hasOwn(current, property)) {
      throw new Error(
        `Duplicate timeline property ${property} on ${target.kind} ${target.id}`,
      );
    }
    targets.set(
      id,
      Object.freeze({
        ...current,
        [property]:
          property === "worldOffset" ? Object.freeze([...value]) : value,
      }),
    );
  }
  return Object.freeze({
    placements: Object.freeze(new PresentationTargetMap(placements)),
    groups: Object.freeze(new PresentationTargetMap(groups)),
  });
}
