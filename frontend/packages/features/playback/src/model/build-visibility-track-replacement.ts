import type { VisibilityTrack } from "@camera-path/types/api";

export type VisibilityKeyDraft = {
  id: string;
  seconds: string;
  visible: boolean;
};

export type VisibilityTrackDraft = Pick<VisibilityTrack, "target"> & {
  enabled: boolean;
  keys: VisibilityKeyDraft[];
  remove: boolean;
};

export function buildVisibilityTrackReplacement(
  baseline: readonly VisibilityTrack[],
  draft: VisibilityTrackDraft,
  duration: number,
): { tracks: VisibilityTrack[] } | { error: string } {
  const index = baseline.findIndex(
    (track) => track.target.id === draft.target.id,
  );
  if (draft.remove) return { tracks: baseline.filter((_, i) => i !== index) };
  if (index < 0 && baseline.length >= 512)
    return {
      error:
        "The project already has 512 visibility tracks. Remove one before adding another.",
    };

  const keys = [];
  const times = new Set<number>();
  for (const key of draft.keys) {
    const time = Number(key.seconds);
    if (
      !key.seconds.trim() ||
      !Number.isFinite(time) ||
      time < 0 ||
      time > duration
    )
      return {
        error: `Enter a time from 0 to ${duration} seconds for each key.`,
      };
    if (times.has(time))
      return { error: "Each key in this track needs a unique time." };
    times.add(time);
    keys.push({ id: key.id, time_seconds: time, value: key.visible });
  }
  keys.sort((a, b) => a.time_seconds - b.time_seconds);
  const track: VisibilityTrack = {
    property: "visible",
    target: draft.target,
    enabled: draft.enabled,
    keys,
  };
  const tracks = [...baseline];
  if (index < 0) tracks.push(track);
  else tracks[index] = track;
  return { tracks };
}
