import type {
  TimelinePresentationFrame,
  TimelinePresentationProperties,
  TimelinePresentationSample,
} from "@camera-path/types/timeline-presentation";

/** Combine samples already evaluated for one time. Unowned properties stay absent. */
export function composeTimelinePresentation(
  samples: readonly TimelinePresentationSample[],
): TimelinePresentationFrame {
  const placements = new Map<string, Partial<TimelinePresentationProperties>>();
  const groups = new Map<string, Partial<TimelinePresentationProperties>>();
  for (const { target, property, value } of samples) {
    const targets = target.kind === "placement" ? placements : groups;
    const current = targets.get(target.id);
    if (current && Object.hasOwn(current, property)) {
      throw new Error(
        `Duplicate timeline property ${property} on ${target.kind} ${target.id}`,
      );
    }
    targets.set(target.id, { ...current, [property]: value });
  }
  return { placements, groups };
}
