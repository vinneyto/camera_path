import type { ScenePresentation } from "@camera-path/store/editor-store";
import { timelineTargetKey } from "@camera-path/types/timeline-target-key";
import type { SceneObject, VisibilityTargetKind } from "@camera-path/types/api";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { TimelineVisibilityTrack } from "@camera-path/trajectory-math/lib/sample-visibility-track";
import type { ViewportTimelineSource } from "@camera-path/scene-runtime/viewport/viewport-timeline-frame";

import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import { readViewportExplodeTracks } from "./read-viewport-explode-tracks";
import { readViewportDropTracks } from "./read-viewport-drop-tracks";
import { readViewportFadeTracks } from "./read-viewport-fade-tracks";

/** Project the revision-paired, eligible saved list onto the actual drawn side. */
export function readViewportTimelineVisibility({
  projectId,
  etag,
  saved,
  displayed,
  presentation,
  trajectory,
  bounds,
  onMalformed,
}: {
  projectId: string;
  etag?: string;
  saved?: readonly SceneObject[];
  displayed?: readonly SceneObject[];
  presentation?: ScenePresentation;
  trajectory?: Pick<CompiledTrajectory, "project_id" | "revision" | "timeline">;
  bounds?: Readonly<Record<string, SceneSurfaceBounds>>;
  /** Distinguish invalid admitted tracks from a legitimately empty source. */
  onMalformed?: () => void;
}): ViewportTimelineSource | undefined {
  if (
    !saved ||
    !displayed ||
    !trajectory ||
    trajectory.project_id !== projectId ||
    !Number.isSafeInteger(trajectory.revision) ||
    trajectory.revision < 0 ||
    etag !== `"${trajectory.revision}"`
  )
    return;
  // Projected camera proposals can have been compiled and stored before a
  // visibility edit. Only use the paired saved payload, never their key list
  // or the separate stale_visibility_tracks repair list.
  const timeline = trajectory.timeline;
  if (!timeline) return;
  const authored = timeline.visibility_tracks ?? [];
  if (
    !authored.length &&
    !timeline.fade_in_tracks?.length &&
    !timeline.fade_out_tracks?.length &&
    !timeline.drop_in_tracks?.length &&
    !timeline.explode_tracks?.length
  )
    return;
  const savedById = new Map(saved.map((object) => [object.id, object]));
  const displayedById = new Map(displayed.map((object) => [object.id, object]));
  const seen = new Set<string>();
  const tracks: TimelineVisibilityTrack[] = [];
  const annotations: ViewportTimelineSource["objects"][number][] = [];
  const placementKind = (object: SceneObject): VisibilityTargetKind =>
    object.group
      ? "group"
      : object.light
        ? "light"
        : object.skybox
          ? "skybox"
          : "placement";
  for (const track of authored) {
    const { target, keys } = track;
    if (track.property !== "visible" || track.enabled === false || !keys.length)
      continue;
    const savedObject = savedById.get(target.id);
    const displayedObject = displayedById.get(target.id);
    const id = timelineTargetKey(target.kind, target.id);
    const annotation =
      target.kind === "text_label" ||
      target.kind === "distance_measurement" ||
      target.kind === "area_measurement";
    if (
      !annotation &&
      (!savedObject ||
        !displayedObject ||
        savedObject.project_id !== projectId ||
        displayedObject.project_id !== projectId ||
        target.kind !== placementKind(savedObject) ||
        target.kind !== placementKind(displayedObject) ||
        presentation?.recreatedIds?.has(target.id) ||
        presentation?.draftPlacements?.has(target.id))
    )
      continue;
    if (seen.has(id)) {
      onMalformed?.();
      return;
    }
    seen.add(id);
    // The compiled timeline only exposes same-project, active annotation IDs.
    // Their independently queried render owners can be absent while loading.
    if (annotation)
      annotations.push(Object.freeze({ id, parent_id: null, visible: true }));
    let last = -Infinity;
    const keyIds = new Set<string>();
    const snapshot: TimelineVisibilityTrack["keys"][number][] = [];
    for (const key of keys) {
      if (
        !key.id ||
        keyIds.has(key.id) ||
        !Number.isFinite(key.time_seconds) ||
        key.time_seconds < 0 ||
        key.time_seconds <= last ||
        typeof key.value !== "boolean"
      ) {
        onMalformed?.();
        return;
      }
      last = key.time_seconds;
      keyIds.add(key.id);
      snapshot.push(Object.freeze({ ...key }));
    }
    tracks.push(
      Object.freeze({
        property: "visible",
        enabled: true,
        target: Object.freeze({ ...target }),
        keys: Object.freeze(snapshot),
      }),
    );
  }
  const fadeTracks = readViewportFadeTracks(
    timeline.fade_in_tracks ?? [],
    savedById,
    displayedById,
    projectId,
    timeline.duration_seconds,
    presentation,
  );
  const annotationFades = [
    ...(timeline.fade_in_tracks ?? []).filter(
      ({ target }) => target.kind !== "placement" && target.kind !== "group",
    ),
    ...(timeline.fade_out_tracks ?? []),
  ].filter(({ enabled }) => enabled !== false);
  for (const { target } of annotationFades) {
    const id = timelineTargetKey(target.kind, target.id);
    if (!seen.has(id))
      annotations.push(Object.freeze({ id, parent_id: null, visible: true }));
    seen.add(id);
  }
  const dropTracks = readViewportDropTracks(
    timeline.drop_in_tracks ?? [],
    savedById,
    displayedById,
    projectId,
    timeline.duration_seconds,
    presentation,
  );
  const explode = readViewportExplodeTracks(
    timeline.explode_tracks ?? [],
    savedById,
    displayedById,
    projectId,
    timeline.duration_seconds,
    tracks,
    bounds,
    presentation,
  );
  if (
    !tracks.length &&
    !fadeTracks.length &&
    !annotationFades.length &&
    !dropTracks.length &&
    !explode.tracks.length
  )
    return;
  return Object.freeze({
    revision: trajectory.revision,
    ...(annotationFades.length ? { annotationFades } : {}),
    ...(fadeTracks.length || dropTracks.length || annotationFades.length
      ? { durationSeconds: timeline.duration_seconds }
      : {}),
    tracks: Object.freeze(tracks),
    ...(fadeTracks.length ? { fadeTracks } : {}),
    ...(dropTracks.length ? { dropTracks } : {}),
    ...(explode.tracks.length
      ? {
          explodeTracks: explode.tracks,
          radialDirections: explode.radialDirections,
        }
      : {}),
    objects: Object.freeze([
      ...annotations,
      ...displayed.map(
        ({ id, parent_id, visible, group, primitive, format, light, skybox }) =>
          Object.freeze({
            id,
            parent_id,
            visible,
            group,
            ...(fadeTracks.length &&
            !group &&
            !light &&
            !skybox &&
            (primitive || format === "glb")
              ? { mesh: true }
              : {}),
          }),
      ),
    ]),
  });
}
