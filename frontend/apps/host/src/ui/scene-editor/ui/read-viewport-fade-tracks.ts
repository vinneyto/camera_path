import type { ScenePresentation } from "@camera-path/store/editor-store";
import type { FadeInTrack, SceneObject } from "@camera-path/types/api";

export function readViewportFadeTracks(
  authored: readonly FadeInTrack[],
  saved: ReadonlyMap<string, SceneObject>,
  displayed: ReadonlyMap<string, SceneObject>,
  projectId: string,
  duration: number,
  presentation?: ScenePresentation,
) {
  const seen = new Set<string>();
  const tracks: FadeInTrack[] = [];
  for (const track of authored) {
    const { target, start_seconds, duration_seconds } = track;
    if (
      track.enabled === false ||
      track.kind !== "fade_in" ||
      presentation?.recreatedIds?.has(target.id) ||
      presentation?.draftPlacements?.has(target.id)
    )
      continue;
    if (
      ![saved.get(target.id), displayed.get(target.id)].every(
        (object) =>
          object?.project_id === projectId &&
          !object.light &&
          !object.skybox &&
          (target.kind === "group"
            ? object.group
            : !object.group && (object.primitive || object.format === "glb")),
      )
    )
      continue;
    const end = start_seconds + duration_seconds;
    if (
      seen.has(target.id) ||
      !Number.isFinite(start_seconds) ||
      !Number.isFinite(duration_seconds) ||
      start_seconds < 0 ||
      end <= start_seconds ||
      end > duration
    )
      continue;
    seen.add(target.id);
    tracks.push(
      Object.freeze({ ...track, target: Object.freeze({ ...target }) }),
    );
  }
  return Object.freeze(tracks);
}
