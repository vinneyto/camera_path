import type { FadeInTrack } from "@camera-path/types/api";
import type { TimelinePresentationSample } from "@camera-path/types/timeline-presentation";

import { timelineIntervalEnd } from "./timeline-interval-end";

/** Sample the closed authored interval, independently of how the playhead arrived. */
export function sampleMeshGroupFadeIn(
  track: FadeInTrack,
  seconds: number,
  duration = Infinity,
):
  | Extract<TimelinePresentationSample, { property: "opacityFactor" }>
  | undefined {
  if (track.target.kind !== "placement" && track.target.kind !== "group")
    return;
  const end = timelineIntervalEnd(
    track.start_seconds,
    track.duration_seconds,
    duration,
  );
  if (
    end === undefined ||
    track.enabled === false ||
    !Number.isFinite(seconds) ||
    seconds < track.start_seconds ||
    seconds > end
  )
    return;
  const t =
    seconds === end
      ? 1
      : (seconds - track.start_seconds) / (end - track.start_seconds);
  return {
    target: { kind: track.target.kind, id: track.target.id },
    property: "opacityFactor",
    value: t * t * (3 - 2 * t),
  };
}
