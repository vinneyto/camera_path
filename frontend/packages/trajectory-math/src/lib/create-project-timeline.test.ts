import { expect, it } from "vitest";
import { createProjectTimeline } from "@camera-path/trajectory-math";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import golden from "./project-timeline-legacy-golden.json";
import { legacyFixture as route } from "./project-timeline-legacy-fixture";

it("preserves measured legacy duration, warp, and camera/channel interpolation at matching seconds", () => {
  const timeline = createProjectTimeline(route);
  expect(timeline.duration).toBe(golden.duration);
  expect(golden.keyPositions.map(timeline.secondsAtLegacyProgress)).toEqual(
    golden.keySeconds,
  );
  for (const old of golden.samples) {
    const frame = timeline.at(old.seconds);
    expect(frame.cameraProgress).toBe(old.progress);
    expect(frame.pose?.position.toArray()).toEqual(old.position);
    expect(frame.pose?.quaternion.toArray()).toEqual(old.quaternion);
    expect(frame.pose?.up.toArray()).toEqual(old.up);
    expect(frame.orientation).toEqual(old.orientation);
    expect(frame.depthOfField).toEqual(old.dof);
    expect(frame.legacySpeed).toBe(old.speed);
  }
});

const overlay: NonNullable<CompiledTrajectory["timeline"]> = {
  duration_seconds: 10,
  camera_progress: {
    kind: "camera_progress",
    enabled: true,
    keys: [
      {
        id: "first",
        time_seconds: 0,
        progress: 0.1,
        interpolation_to_next: "hold",
      },
      {
        id: "same",
        time_seconds: 3,
        progress: 0.7,
        interpolation_to_next: "linear",
      },
      { id: "last", time_seconds: 7, progress: 0.7 },
    ],
  },
  orientation: {
    kind: "camera_orientation",
    keys: [
      {
        id: "first",
        time_seconds: 0,
        orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
        interpolation_to_next: "linear",
      },
      {
        id: "same",
        time_seconds: 3,
        orientation: { yaw_deg: 90, pitch_deg: 0, roll_deg: 0 },
      },
    ],
  },
  depth_of_field: {
    kind: "depth_of_field",
    keys: [
      {
        id: "first",
        time_seconds: 0,
        bokeh_scale: 2,
        focus_range_scale: 0.25,
        focus: { kind: "center_weighted_9" },
      },
      {
        id: "same",
        time_seconds: 3,
        bokeh_scale: 10,
        focus_range_scale: 0.25,
        focus: { kind: "center_weighted_9" },
      },
    ],
  },
};

it("evaluates simultaneous keys independently, including holds and reverse traversal", () => {
  const timeline = createProjectTimeline({ ...route, timeline: overlay });
  const before = timeline.at(1.5);
  expect(before.cameraProgress).toBe(0.1);
  expect(before.orientation?.yaw_deg).toBe(45);
  expect(before.depthOfField?.bokeh_scale).toBe(2);
  const frame = timeline.at(3);
  expect(frame.cameraProgress).toBe(0.7);
  expect(frame.orientation?.yaw_deg).toBe(90);
  expect(frame.depthOfField?.bokeh_scale).toBe(10);
  expect(timeline.at(8).cameraProgress).toBe(0.7);
  expect(timeline.at(3)).toEqual(frame);
  expect(timeline.at(1.5)).toEqual(before);
  expect(timeline.at(1.5).pose?.position.toArray()).toEqual(
    timeline.at(0.1).pose?.position.toArray(),
  );
});

it("keeps independent tracks with a stationary or missing route", () => {
  const active = createProjectTimeline({ ...route, timeline: overlay }).at(4);
  const missingRoute = {
    ...route,
    position_segments: [],
    arc_length_table: [],
    total_length: 0,
    duration_seconds: 0,
  };
  const disabled =
    typeof overlay.camera_progress === "object" && overlay.camera_progress
      ? { ...overlay.camera_progress, enabled: false }
      : null;
  for (const source of [
    { ...route, timeline: { ...overlay, camera_progress: disabled } },
    { ...route, timeline: { ...overlay, camera_progress: null } },
    { ...missingRoute, timeline: overlay },
  ]) {
    const timeline = createProjectTimeline(source);
    expect(timeline.duration).toBe(10);
    expect(timeline.at(4)).toMatchObject({
      cameraProgress: null,
      pose: null,
      orientation: active.orientation,
      depthOfField: active.depthOfField,
    });
    expect(timeline.cameraAt(4)).toEqual({
      pose: null,
      localOrientation: active.orientation,
    });
  }
  expect(createProjectTimeline(null).duration).toBeGreaterThan(0);
  const keepLegacyChannel = createProjectTimeline({
    ...route,
    timeline: {
      ...overlay,
      orientation: "legacy",
      depth_of_field: "legacy",
      camera_progress: null,
    },
  });
  const old = createProjectTimeline(route);
  expect(keepLegacyChannel.cameraAt(4)).toEqual({
    pose: null,
    localOrientation: null,
  });
  expect(
    createProjectTimeline({
      ...route,
      timeline: {
        ...overlay,
        camera_progress: null,
        orientation: { kind: "camera_orientation", keys: [] },
      },
    }).cameraAt(4),
  ).toEqual({ pose: null, localOrientation: null });
  expect(keepLegacyChannel.at(4)).toMatchObject({
    orientation: old.at(4).orientation,
    depthOfField: old.at(4).depthOfField,
    legacySpeed: old.at(4).legacySpeed,
  });
});
