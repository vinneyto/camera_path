import type { ScenePresentation } from "@camera-path/store/editor-store";
import type { DropInTrack, SceneObject } from "@camera-path/types/api";

export function readViewportDropTracks(
  authored: readonly DropInTrack[],
  saved: ReadonlyMap<string, SceneObject>,
  displayed: ReadonlyMap<string, SceneObject>,
  projectId: string,
  duration: number,
  presentation?: ScenePresentation,
) {
  const seen = new Set<string>();
  const tracks: DropInTrack[] = [];
  for (const track of authored) {
    const {
      target,
      start_seconds,
      duration_seconds,
      distance_metres,
      direction,
    } = track;
    if (
      track.enabled === false ||
      track.kind !== "drop_in" ||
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
          target.kind === (object.group ? "group" : "placement"),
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
      end > duration ||
      !Number.isFinite(distance_metres) ||
      distance_metres < 0 ||
      (direction &&
        (direction.length !== 3 ||
          !direction.every(Number.isFinite) ||
          direction.every((value) => value === 0)))
    )
      continue;
    seen.add(target.id);
    const copy = direction && ([...direction] as typeof direction);
    if (copy) Object.freeze(copy);
    tracks.push(
      Object.freeze({
        ...track,
        direction: copy,
        target: Object.freeze({ ...target }),
      }),
    );
  }
  return Object.freeze(tracks);
}
