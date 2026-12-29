import { ViewportTimelineFrame } from "@camera-path/scene-runtime/viewport/viewport-timeline-frame";
import { viewportTimelinePlacements } from "@camera-path/scene-runtime/viewport/viewport-timeline-placements";
import { Group, PerspectiveCamera, Scene } from "three";
import { describe, expect, it, vi } from "vitest";
import type { SceneObject, VisibilityTrack } from "@camera-path/types/api";
import { readViewportTimelineVisibility } from "./read-viewport-timeline-visibility";

const placement: SceneObject = {
  id: "placement",
  project_id: "project",
  name: "Fixture mesh",
  parent_id: null,
  position: [1, 2, 3],
  quaternion: [0, 0, 0, 1],
  scale: [1, 2, 1],
  sort_order: 0,
  visible: true,
  format: null,
  download_url: null,
  library_asset_id: null,
  library_asset_file_id: null,
  primitive: '{"type":"cube"}',
};
const group = { ...placement, id: "group", group: true, primitive: null };
const reused = { ...placement, id: "reused" };
const retired = { ...placement, id: "retired" };
const track: VisibilityTrack = {
  property: "visible",
  enabled: true,
  target: { kind: "placement", id: placement.id },
  keys: [{ id: "key", time_seconds: 1.25, value: false }],
};
const groupTrack: VisibilityTrack = {
  ...track,
  target: { kind: "group", id: group.id },
};
const retiredTrack = { ...track, target: { ...track.target, id: retired.id } };
const reusedTrack = { ...track, target: { ...track.target, id: reused.id } };
const saved = [placement, group, reused, retired];
const scope = {
  projectId: "project",
  etag: '"7"',
  saved,
  displayed: saved,
  trajectory: {
    project_id: "project",
    revision: 7,
    timeline: {
      duration_seconds: 3,
      visibility_tracks: [track, groupTrack, reusedTrack],
      stale_visibility_tracks: [retiredTrack],
    },
  },
};

describe("revision-paired viewport visibility", () => {
  it("distinguishes malformed keyed input from source-off after removing a target", () => {
    const onMalformed = vi.fn();
    const invalid = {
      ...scope,
      onMalformed,
      trajectory: {
        ...scope.trajectory,
        timeline: {
          ...scope.trajectory.timeline,
          visibility_tracks: [track, track],
        },
      },
    };
    expect(
      readViewportTimelineVisibility({ ...invalid, displayed: [group] }),
    ).toBeUndefined();
    expect(onMalformed).not.toHaveBeenCalled();
    expect(readViewportTimelineVisibility(invalid)).toBeUndefined();
    expect(onMalformed).toHaveBeenCalledOnce();
  });
  it("samples active saved targets on the displayed hierarchy, not the repair list, without mutating transforms", () => {
    const canonical = readViewportTimelineVisibility(scope);
    expect(canonical?.tracks).toEqual([track, groupTrack, reusedTrack]);
    expect(canonical?.tracks[0].keys).not.toBe(track.keys);
    expect(Object.isFrozen(canonical?.tracks[0].keys)).toBe(true);
    const displayed = [
      { ...placement, parent_id: group.id },
      group,
      reused,
      retired,
    ];
    const pending = readViewportTimelineVisibility({
      ...scope,
      displayed,
      presentation: { objects: displayed, recreatedIds: new Set([reused.id]) },
    });
    expect(pending?.tracks).toEqual([track, groupTrack]);
    expect(pending?.objects[0]).toEqual({
      id: placement.id,
      parent_id: group.id,
      visible: true,
    });
    expect(pending?.revision).toBe(canonical?.revision);
    expect(pending).not.toBe(canonical);
    expect(placement.parent_id).toBeNull();
    expect(placement.position).toEqual([1, 2, 3]);
  });

  it("skips missing/mismatched placements without suppressing a valid sibling", () => {
    const projected = readViewportTimelineVisibility({
      ...scope,
      displayed: [{ ...placement, group: true }, group],
    });
    expect(projected?.tracks).toEqual([groupTrack]);
  });

  it("supplies no source across revision/project gaps or with only absent, disabled, empty or retired tracks", () => {
    expect(
      readViewportTimelineVisibility({ ...scope, etag: '"8"' }),
    ).toBeUndefined();
    expect(
      readViewportTimelineVisibility({ ...scope, etag: 'W/"7"' }),
    ).toBeUndefined();
    expect(
      readViewportTimelineVisibility({ ...scope, projectId: "other" }),
    ).toBeUndefined();
    for (const tracks of [
      undefined,
      [],
      [{ ...track, enabled: false }],
      [{ ...track, keys: [] }],
    ]) {
      expect(
        readViewportTimelineVisibility({
          ...scope,
          trajectory: {
            ...scope.trajectory,
            timeline: {
              ...scope.trajectory.timeline,
              visibility_tracks: tracks,
            },
          },
        }),
      ).toBeUndefined();
    }
  });

  it("rejects duplicate tracks and invalid key order", () => {
    for (const tracks of [
      [track, track],
      [
        {
          ...track,
          keys: [
            track.keys[0],
            { ...track.keys[0], id: "earlier", time_seconds: 1 },
          ],
        },
      ],
    ]) {
      expect(
        readViewportTimelineVisibility({
          ...scope,
          trajectory: {
            ...scope.trajectory,
            timeline: {
              ...scope.trajectory.timeline,
              visibility_tracks: tracks,
            },
          },
        }),
      ).toBeUndefined();
    }
  });
});

it("spreads mounted members when a key shows an authored-hidden group", () => {
  const hiddenGroup = { ...group, visible: false };
  const left = { ...placement, id: "left", parent_id: group.id };
  const right = { ...placement, id: "right", parent_id: group.id };
  const hidden = {
    ...placement,
    id: "hidden",
    parent_id: group.id,
    visible: false,
  };
  const objects = [hiddenGroup, left, right, hidden];
  const source = readViewportTimelineVisibility({
    ...scope,
    saved: objects,
    displayed: objects,
    trajectory: {
      ...scope.trajectory,
      timeline: {
        duration_seconds: 3,
        visibility_tracks: [
          {
            ...groupTrack,
            keys: [{ id: "show", time_seconds: 1, value: true }],
          },
        ],
        explode_tracks: [
          {
            kind: "explode",
            target: { kind: "group", id: group.id },
            keys: [
              { id: "assembled", time_seconds: 0, spread_metres: 0 },
              { id: "spread", time_seconds: 1, spread_metres: 2 },
            ],
          },
        ],
      },
    },
    bounds: {
      left: { center: [-1, 0, 0], radius: 0.5 },
      right: { center: [1, 0, 0], radius: 0.5 },
      hidden: { center: [0, 0, 0], radius: 0.5 },
    },
  });
  expect(source?.radialDirections?.get(group.id)?.get(left.id)).toEqual([
    -1, 0, 0,
  ]);

  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const mount = (id: string, x: number, visible: boolean) => {
    const object = new Group();
    object.position.x = x;
    object.visible = visible;
    viewportTimelinePlacements.set(object, id);
    scene.add(object);
    return object;
  };
  const a = mount(left.id, -1, false);
  const b = mount(right.id, 1, false);
  const control = mount(hidden.id, 0, false);
  const owner = new ViewportTimelineFrame(scene, {
    container: null,
    createCloud: () => {
      throw new Error("No cloud in this test");
    },
    createHighlightVolume: () => {
      throw new Error("No highlight in this test");
    },
    dispose: vi.fn(),
    invalidate: vi.fn(),
  });
  const seek = (elapsedSeconds: number, draw: () => void) => {
    const render = vi.fn(draw);
    expect(
      owner.submit({
        source,
        elapsedSeconds,
        camera,
        draw: render,
        canDraw: () => true,
        capture: false,
      }),
    ).toBe(true);
    expect(render).toHaveBeenCalledOnce();
  };
  seek(0, () =>
    expect([a.visible, b.visible, control.visible]).toEqual([
      false,
      false,
      false,
    ]),
  );
  seek(1, () => {
    expect([a.visible, b.visible, control.visible]).toEqual([
      true,
      true,
      false,
    ]);
    expect([a.matrixWorld.elements[12], b.matrixWorld.elements[12]]).toEqual([
      -3, 3,
    ]);
  });
  seek(0, () =>
    expect([a.visible, b.visible, control.visible]).toEqual([
      false,
      false,
      false,
    ]),
  );
  owner.reset();
});
