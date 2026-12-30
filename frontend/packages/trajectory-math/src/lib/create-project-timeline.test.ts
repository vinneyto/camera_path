import { expect, it } from "vitest";
import { createProjectTimeline } from "@camera-path/trajectory-math";
import { evaluateTrajectoryCameraPose } from "./evaluate-trajectory-camera-pose";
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

it("keeps a legacy yaw hold when the adjacent depth-of-field key fires first", () => {
  const focusPosition = 0.7499999999999998;
  const yawPosition = 0.7499999999999999;
  const timeline = createProjectTimeline({
    ...route,
    duration_seconds: 6.25,
    motion_profile: {
      default_speed: 1,
      keyframes: [
        {
          id: "slow",
          path_position: 0,
          speed: 1,
          interpolation_to_next: "hold",
        },
        {
          id: "fast",
          path_position: 0.5,
          speed: 4,
          interpolation_to_next: "hold",
        },
      ],
    },
    camera_track: {
      ...route.camera_track,
      orientation_keyframes: [
        {
          id: "old-yaw",
          path_position: 0.0126,
          orientation: { yaw_deg: 10, pitch_deg: 0, roll_deg: 0 },
          interpolation_to_next: "hold",
        },
        {
          id: "new-yaw",
          path_position: yawPosition,
          orientation: { yaw_deg: 20, pitch_deg: 0, roll_deg: 0 },
          interpolation_to_next: "hold",
        },
      ],
      depth_of_field_keyframes: [
        { ...route.camera_track.depth_of_field_keyframes[0], bokeh_scale: 2 },
        {
          ...route.camera_track.depth_of_field_keyframes[1],
          path_position: focusPosition,
          bokeh_scale: 8,
        },
      ],
    },
  });

  // Four consecutive Float64 seconds. At the focus key the authored progress
  // is still below the yaw key, but subtracting the left yaw key rounds both
  // distances to the same value.
  const focusSeconds = 5.625292831485241;
  const yawSeconds = 5.6252928314852415;
  expect(timeline.seekableSecondsAtLegacyProgress(focusPosition)).toBe(
    focusSeconds,
  );
  expect(timeline.seekableSecondsAtLegacyProgress(yawPosition)).toBe(
    yawSeconds,
  );
  expect(timeline.frameAt(focusSeconds).pathPosition).toBe(focusPosition);
  expect(timeline.frameAt(yawSeconds).pathPosition).toBeGreaterThanOrEqual(
    yawPosition,
  );

  const samples = [
    { seconds: 5.62529283148524, bokeh: 2, yaw: 10 },
    { seconds: focusSeconds, bokeh: 8, yaw: 10 },
    { seconds: yawSeconds, bokeh: 8, yaw: 20 },
    { seconds: 5.625292831485242, bokeh: 8, yaw: 20 },
  ];
  for (const { seconds, bokeh, yaw } of [...samples, ...samples.toReversed()]) {
    const frame = timeline.at(seconds);
    expect(frame.elapsed).toBe(seconds);
    expect(frame.depthOfField?.bokeh_scale).toBe(bokeh);
    expect(frame.orientation?.yaw_deg, `yaw at ${seconds}s`).toBe(yaw);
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

it("drives the camera at manual route progress without replacing authored seconds samples", () => {
  const timeline = createProjectTimeline({
    ...route,
    timeline: {
      duration_seconds: 10,
      camera_progress: {
        kind: "camera_progress",
        keys: [
          {
            id: "start",
            time_seconds: 0,
            progress: 0.8,
            interpolation_to_next: "hold",
          },
          {
            id: "hold",
            time_seconds: 5,
            progress: 0.8,
            interpolation_to_next: "linear",
          },
          { id: "end", time_seconds: 10, progress: 0.2 },
        ],
      },
    },
  });
  for (const [seconds, progress, authored] of [
    [4, 0.4, 0.8],
    [5, 0.5, 0.8],
    [9, 0.9, 0.32],
  ]) {
    const touchRoute = {
      projectId: route.project_id,
      revision: route.revision,
      progress,
    };
    const position = timeline.cameraAt(seconds, touchRoute).pose?.position;
    expect(position).toEqual(
      evaluateTrajectoryCameraPose(route, progress)?.position,
    );
    expect(timeline.frameAt(seconds).cameraProgress).toBeCloseTo(authored);
    expect(
      timeline.cameraAt(seconds, {
        ...touchRoute,
        revision: route.revision + 1,
      }).pose,
    ).toEqual(timeline.cameraAt(seconds).pose);
    expect(position).not.toEqual(timeline.cameraAt(seconds).pose?.position);
  }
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
      fov: null,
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
    fov: null,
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
  ).toEqual({ pose: null, localOrientation: null, fov: null });
  expect(keepLegacyChannel.at(4)).toMatchObject({
    orientation: old.at(4).orientation,
    depthOfField: old.at(4).depthOfField,
    legacySpeed: old.at(4).legacySpeed,
  });
});
