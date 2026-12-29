import { expect, it } from "vitest";
import type { CompiledProjectTimeline } from "@camera-path/types/api";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { getTimelineTrackPresence } from "./get-timeline-track-presence";
import { legacyFixture } from "./project-timeline-legacy-fixture";

const route: CompiledTrajectory = {
  ...legacyFixture,
  camera_track: {
    default_aim: { kind: "follow_path", direction: "forward" },
    default_orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
    world_up: [0, 1, 0],
    keyframes: [],
    orientation_keyframes: [],
    depth_of_field_keyframes: [],
  },
  motion_profile: { default_speed: 1, keyframes: [] },
};
const empty = {
  ...route,
  total_length: 0,
  position_segments: [],
  arc_length_table: [],
};
const clock = { duration_seconds: 10, camera_progress: null };

it("distinguishes the legacy virtual motion track from geometry and duration", () => {
  expect(getTimelineTrackPresence().hasTracks).toBe(false);
  expect(getTimelineTrackPresence(empty).hasTracks).toBe(false);
  expect(
    getTimelineTrackPresence({ ...empty, timeline: clock }).hasTracks,
  ).toBe(false);
  expect(getTimelineTrackPresence(route).hasTracks).toBe(true);
  expect(
    getTimelineTrackPresence({ ...route, timeline: clock }).hasTracks,
  ).toBe(false);
});

it("counts persisted empty and disabled tracks without requiring a route", () => {
  const tracks: Partial<CompiledProjectTimeline>[] = [
    { orientation: { kind: "camera_orientation", keys: [] } },
    { depth_of_field: { kind: "depth_of_field", keys: [] } },
    {
      visibility_tracks: [
        {
          property: "visible",
          target: { kind: "group", id: "assembly" },
          enabled: false,
          keys: [],
        },
      ],
    },
    {
      camera_progress: {
        kind: "camera_progress",
        enabled: false,
        keys: [{ id: "key", time_seconds: 0, progress: 0 }],
      },
    },
  ];
  for (const track of tracks) {
    const trajectory = { ...empty, timeline: { ...clock, ...track } };
    expect(getTimelineTrackPresence(trajectory).hasTracks).toBe(true);
  }
});

it("does not count retired visibility tracks as playable lanes", () => {
  expect(
    getTimelineTrackPresence({
      ...empty,
      timeline: {
        ...clock,
        stale_visibility_tracks: [
          {
            property: "visible",
            target: { kind: "group", id: "retired" },
            keys: [{ id: "hide", time_seconds: 2, value: false }],
          },
        ],
      },
    }).hasTracks,
  ).toBe(false);
});

it("keeps configured legacy lanes and suppresses overridden legacy keys", () => {
  const legacy = {
    ...empty,
    camera_track: legacyFixture.camera_track,
    motion_profile: legacyFixture.motion_profile,
  };
  expect(getTimelineTrackPresence(legacy)).toMatchObject({
    speed: true,
    aim: true,
    orientation: true,
    focus: true,
  });
  expect(
    getTimelineTrackPresence({
      ...legacy,
      timeline: {
        ...clock,
        orientation: { kind: "camera_orientation", keys: [] },
        depth_of_field: { kind: "depth_of_field", keys: [] },
      },
    }),
  ).toMatchObject({ speed: true, aim: true, orientation: false, focus: false });
});
