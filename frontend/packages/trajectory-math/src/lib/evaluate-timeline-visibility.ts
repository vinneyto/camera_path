import type { TimelinePresentationSource } from "@camera-path/types/timeline-presentation";
import type { TimelinePresentationEvaluators } from "./create-timeline-frame-runtime";
import {
  sampleVisibilityTrack,
  type TimelineVisibilitySample,
} from "./sample-visibility-track";

/** Sample visibility tracks on the displayed source. Upstream owns target eligibility. */
export const evaluateTimelineVisibility: NonNullable<
  TimelinePresentationEvaluators<TimelinePresentationSource>["visible"]
> = (source, elapsedSeconds) => {
  const samples: TimelineVisibilitySample[] = [];
  for (const track of source.tracks) {
    if (track.property !== "visible") continue;
    const sample = sampleVisibilityTrack(track, elapsedSeconds);
    if (sample !== undefined) samples.push(sample);
  }
  return samples;
};
