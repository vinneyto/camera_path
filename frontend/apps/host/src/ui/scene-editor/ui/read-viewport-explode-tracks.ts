import type { ScenePresentation } from "@camera-path/store/editor-store";
import type { ExplodeTrack, SceneObject } from "@camera-path/types/api";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import { resolveGroupRadialLayout } from "@camera-path/scene-runtime/viewport/resolve-group-radial-layout";
import type { ViewportOffsets } from "@camera-path/scene-runtime/viewport/resolve-viewport-offsets";
import type { TimelinePresentationProperties } from "@camera-path/types/timeline-presentation";
import type { TimelineVisibilityTrack } from "@camera-path/trajectory-math/lib/sample-visibility-track";
import { readExplodeVisibleMembers } from "./read-explode-visible-members";

export function readViewportExplodeTracks(
  authored: readonly ExplodeTrack[],
  saved: ReadonlyMap<string, SceneObject>,
  displayed: ReadonlyMap<string, SceneObject>,
  projectId: string,
  duration: number,
  visibilityTracks: readonly TimelineVisibilityTrack[],
  bounds?: Readonly<Record<string, SceneSurfaceBounds>>,
  presentation?: ScenePresentation,
) {
  const tracks: ExplodeTrack[] = [];
  const radialDirections = new Map<string, ViewportOffsets>();
  if (!authored.length) return { tracks, radialDirections };
  const objects = [...displayed.values()];
  let visibleMembers: ReadonlySet<string> | undefined;
  const seen = new Set<string>();
  for (const track of authored) {
    const { target, keys } = track;
    if (
      track.enabled === false ||
      track.kind !== "explode" ||
      target.kind !== "group" ||
      !keys.length ||
      seen.has(target.id) ||
      presentation?.recreatedIds?.has(target.id) ||
      presentation?.draftPlacements?.has(target.id) ||
      ![saved.get(target.id), displayed.get(target.id)].every(
        (object) => object?.project_id === projectId && object.group,
      )
    )
      continue;
    const keyIds = new Set<string>();
    let previous = -1;
    const valid = keys.every((key) => {
      if (
        !key.id ||
        keyIds.has(key.id) ||
        !Number.isFinite(key.time_seconds) ||
        key.time_seconds <= previous ||
        key.time_seconds < 0 ||
        key.time_seconds > duration ||
        !Number.isFinite(key.spread_metres) ||
        key.spread_metres < 0
      )
        return false;
      keyIds.add(key.id);
      previous = key.time_seconds;
      return true;
    });
    if (!valid) continue;
    seen.add(target.id);
    const keySnapshot = keys.map((key) => Object.freeze({ ...key }));
    Object.freeze(keySnapshot);
    tracks.push(
      Object.freeze({
        ...track,
        target: Object.freeze({ ...target }),
        keys: keySnapshot,
      }),
    );

    if (!bounds) continue;
    // Include geometry a Show can reveal, but never let unshowable bounds
    // or the live playhead change the assembled layout membership.
    const members = (visibleMembers ??= readExplodeVisibleMembers(
      objects,
      visibilityTracks,
      duration,
    ));
    const layout = resolveGroupRadialLayout(
      objects,
      (id) => {
        const followed = new Set<string>();
        let node = displayed.get(id);
        while (node?.parent_id && !followed.has(node.id)) {
          if (node.parent_id === target.id) return node.id;
          followed.add(node.id);
          node = displayed.get(node.parent_id);
        }
        return null;
      },
      bounds,
      (id) => members.has(id),
    );
    if (!layout.center) continue;
    const directions = new Map<
      string,
      TimelinePresentationProperties["worldOffset"]
    >();
    for (const [id, center] of layout.directCenters) {
      const radial = center.clone().sub(layout.center).normalize();
      if (radial.lengthSq())
        directions.set(id, Object.freeze(radial.toArray()));
    }
    const descendants = new Map<
      string,
      TimelinePresentationProperties["worldOffset"]
    >();
    for (const [id, member] of layout.memberById) {
      const direction = directions.get(member);
      if (direction) descendants.set(id, direction);
    }
    radialDirections.set(target.id, descendants);
  }
  return { tracks: Object.freeze(tracks), radialDirections };
}
