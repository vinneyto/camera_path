import type { FadeInTrack } from "@camera-path/types/api";
import type { TimelinePresentationSample } from "@camera-path/types/timeline-presentation";

/** Sample the closed authored interval, independently of how the playhead arrived. */
export function sampleMeshGroupFadeIn(
  track: FadeInTrack,
  seconds: number,
):
  | Extract<TimelinePresentationSample, { property: "opacityFactor" }>
  | undefined {
  const end = track.start_seconds + track.duration_seconds;
  if (
    track.enabled === false ||
    !Number.isFinite(seconds) ||
    seconds < track.start_seconds ||
    seconds > end
  )
    return;
  const t =
    seconds === end
      ? 1
      : (seconds - track.start_seconds) / track.duration_seconds;
  return {
    target: track.target,
    property: "opacityFactor",
    value: t * t * (3 - 2 * t),
  };
}
