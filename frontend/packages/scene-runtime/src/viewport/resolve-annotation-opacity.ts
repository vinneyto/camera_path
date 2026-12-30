import { timelineIntervalEnd } from "@camera-path/trajectory-math/lib/timeline-interval-end";
import type { FadeInTrack, FadeOutTrack } from "@camera-path/types/api";
import { timelineTargetKey } from "@camera-path/types/timeline-target-key";

export function resolveAnnotationOpacity(
  tracks: readonly (FadeInTrack | FadeOutTrack)[] | undefined,
  seconds: number,
  duration = Infinity,
) {
  if (!tracks?.length) return;
  const factors = new Map<string, number>();
  for (const track of tracks) {
    const end = timelineIntervalEnd(
      track.start_seconds,
      track.duration_seconds,
      duration,
    );
    if (track.enabled === false || end === undefined) continue;
    const pastEnd = seconds >= end;
    const atOrBeforeStart = seconds <= track.start_seconds;
    const progress = pastEnd
      ? 1
      : atOrBeforeStart
        ? 0
        : (seconds - track.start_seconds) / (end - track.start_seconds);
    const smooth = progress * progress * (3 - 2 * progress);
    const factor = track.kind === "fade_in" ? smooth : 1 - smooth;
    const id = timelineTargetKey(track.target.kind, track.target.id);
    factors.set(id, (factors.get(id) ?? 1) * factor);
  }
  return factors;
}
