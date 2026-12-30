import { Vector3 } from "three";
import { createProjectTimeline } from "./create-project-timeline";
import { describe, expect, it } from "vitest";

import type {
  CompiledTrajectory,
  ResolvedCameraAim,
} from "@camera-path/types/trajectory";

import { evaluateTrajectoryCameraPose } from "@camera-path/trajectory-math/lib/evaluate-trajectory-camera-pose";

function createTrajectory(aim: ResolvedCameraAim): CompiledTrajectory {
  const keyframes = [
    {
      id: "aim",
      path_position: 0,
      aim,
      interpolation_to_next: "smoothstep" as const,
    },
  ];
  return {
    project_id: "project",
    revision: 1,
    position_segments: [
      {
        source_segment_id: "segment",
        p0: [0, 0, 0],
        p1: [1 / 3, 0, 0],
        p2: [2 / 3, 0, 0],
        p3: [1, 0, 0],
        length: 1,
      },
    ],
    arc_length_table: [
      { segment_index: 0, t: 0, distance: 0 },
      { segment_index: 0, t: 1, distance: 1 },
    ],
    total_length: 1,
    duration_seconds: 1,
    motion_profile: { default_speed: 1, keyframes: [] },
    camera_track: {
      depth_of_field_keyframes: [],
      default_aim: { kind: "follow_path", direction: "forward" },
      keyframes,
      default_orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
      orientation_keyframes: [],
      world_up: [0, 1, 0],
    },
    warnings: [],
  };
}

describe("evaluateTrajectoryCameraPose", () => {
  it("places the camera on the path and looks along a follow-path aim", () => {
    const pose = evaluateTrajectoryCameraPose(
      createTrajectory({ kind: "follow_path", direction: "forward" }),
      0.5,
    );
    const forward = new Vector3(0, 0, -1).applyQuaternion(pose.quaternion);

    expect(pose.position.toArray()).toEqual([0.5, 0, 0]);
    expect(forward.distanceTo(new Vector3(1, 0, 0))).toBeLessThan(1e-8);
  });

  it("uses the resolved look-at point for orientation", () => {
    const pose = evaluateTrajectoryCameraPose(
      createTrajectory({
        kind: "look_at_point",
        scene_point_id: "target",
        position: [0.5, 1, -1],
      }),
      0.5,
    );
    const forward = new Vector3(0, 0, -1).applyQuaternion(pose.quaternion);
    const expected = new Vector3(0, 1, -1).normalize();

    expect(forward.distanceTo(expected)).toBeLessThan(1e-8);
  });

  it("keeps the final explicit aim active through the end of the path", () => {
    const trajectory = createTrajectory({
      kind: "look_at_point",
      scene_point_id: "target",
      position: [0.5, 1, -1],
    });

    const pose = evaluateTrajectoryCameraPose(trajectory, 1);
    const forward = new Vector3(0, 0, -1).applyQuaternion(pose.quaternion);
    const expected = new Vector3(-0.5, 1, -1).normalize();

    expect(forward.distanceTo(expected)).toBeLessThan(1e-8);
  });

  it("applies yaw, pitch and roll in the local camera frame", () => {
    const yawTrajectory = createTrajectory({
      kind: "follow_path",
      direction: "forward",
    });
    yawTrajectory.camera_track.default_orientation.yaw_deg = 90;
    const yawForward = new Vector3(0, 0, -1).applyQuaternion(
      evaluateTrajectoryCameraPose(yawTrajectory, 0.5).quaternion,
    );
    expect(yawForward.distanceTo(new Vector3(0, 0, -1))).toBeLessThan(1e-8);

    const pitchTrajectory = createTrajectory({
      kind: "follow_path",
      direction: "forward",
    });
    pitchTrajectory.camera_track.default_orientation.pitch_deg = 90;
    const pitchForward = new Vector3(0, 0, -1).applyQuaternion(
      evaluateTrajectoryCameraPose(pitchTrajectory, 0.5).quaternion,
    );
    expect(pitchForward.distanceTo(new Vector3(0, 1, 0))).toBeLessThan(1e-8);

    const rollTrajectory = createTrajectory({
      kind: "follow_path",
      direction: "forward",
    });
    rollTrajectory.camera_track.default_orientation.roll_deg = 90;
    const rollUp = evaluateTrajectoryCameraPose(rollTrajectory, 0.5).up;
    expect(rollUp.distanceTo(new Vector3(0, 0, 1))).toBeLessThan(1e-8);
  });

  it("builds a stable frame when world up is collinear with the view direction", () => {
    const trajectory = createTrajectory({
      kind: "look_at_point",
      scene_point_id: "target",
      position: [0.5, 1, 0],
    });
    const pose = evaluateTrajectoryCameraPose(trajectory, 0.5);
    const values = [...pose.quaternion.toArray(), ...pose.up.toArray()];

    expect(values.every(Number.isFinite)).toBe(true);
    expect(
      new Vector3(0, 0, -1)
        .applyQuaternion(pose.quaternion)
        .distanceTo(new Vector3(0, 1, 0)),
    ).toBeLessThan(1e-8);
  });
});

it("holds a roll-free frame through opposed seconds Aim, vertical and coincident targets", () => {
  const route = createTrajectory({ kind: "follow_path", direction: "forward" });
  route.timeline = {
    duration_seconds: 4,
    camera_progress: {
      kind: "camera_progress",
      keys: [
        {
          id: "travel-start",
          time_seconds: 0,
          progress: 0,
          interpolation_to_next: "linear",
        },
        { id: "travel-end", time_seconds: 4, progress: 1 },
      ],
    },
    aim: {
      kind: "camera_aim",
      keys: [
        {
          id: "forward",
          time_seconds: 0,
          aim: { kind: "follow_path", direction: "forward" },
        },
        {
          id: "back",
          time_seconds: 1,
          aim: { kind: "follow_path", direction: "backward" },
        },
        {
          id: "vertical",
          time_seconds: 2,
          aim: { kind: "look_at_point", scene_point_id: "above" },
          target_position: [0.5, 1, 0],
        },
        {
          id: "coincident",
          time_seconds: 3,
          aim: { kind: "look_at_point", scene_point_id: "near" },
          target_position: [0.75, 0, 0],
          interpolation_to_next: "hold",
        },
        {
          id: "cut",
          time_seconds: 4,
          aim: { kind: "follow_path", direction: "forward" },
        },
      ],
    },
  };
  const timeline = createProjectTimeline(route);
  const look = (time: number) =>
    new Vector3(0, 0, -1).applyQuaternion(timeline.poseAt(time)!.quaternion);
  expect(look(0).distanceTo(new Vector3(1, 0, 0))).toBeLessThan(1e-8);
  // A positive half-turn from +X travels via -Z.
  expect(look(0.5).distanceTo(new Vector3(0, 0, -1))).toBeLessThan(1e-8);
  expect(
    timeline.poseAt(0.5)!.up.distanceTo(new Vector3(0, 1, 0)),
  ).toBeLessThan(1e-8);
  expect(look(1).distanceTo(new Vector3(-1, 0, 0))).toBeLessThan(1e-8);
  expect(look(2).distanceTo(new Vector3(0, 1, 0))).toBeLessThan(1e-8);
  const forwardOrder = [0, 1, 2, 3, 3.9, 4].map(
    (t) => timeline.poseAt(t)!.quaternion,
  );
  for (const [index, time] of [4, 3.9, 3, 2, 1, 0].entries()) {
    expect(
      timeline.poseAt(time)!.quaternion.angleTo(forwardOrder[5 - index]),
    ).toBeLessThan(1e-7);
  }
  for (const time of [1, 2, 3]) {
    const exact = timeline.poseAt(time)!.quaternion;
    expect(
      exact.angleTo(timeline.poseAt(time - 0.0001)!.quaternion),
    ).toBeLessThan(0.001);
    expect(
      exact.angleTo(timeline.poseAt(time + 0.0001)!.quaternion),
    ).toBeLessThan(0.001);
  }
  expect(
    timeline.poseAt(4)!.quaternion.angleTo(timeline.poseAt(3.99)!.quaternion),
  ).toBeGreaterThan(1);
});

it.each([null, { kind: "camera_progress", enabled: false, keys: [] } as const])(
  "samples seconds Aim at a fixed route start with inactive Progress (%j)",
  (progress) => {
    const route = createTrajectory({
      kind: "follow_path",
      direction: "forward",
    });
    route.timeline = {
      duration_seconds: 4,
      camera_progress: progress === null ? null : { ...progress, keys: [] },
      aim: {
        kind: "camera_aim",
        keys: [
          {
            id: "forward",
            time_seconds: 0,
            aim: { kind: "follow_path", direction: "forward" },
          },
          {
            id: "backward",
            time_seconds: 4,
            aim: { kind: "follow_path", direction: "backward" },
          },
        ],
      },
    };
    const timeline = createProjectTimeline(route);
    const first = timeline.poseAt(0)!;
    const last = timeline.poseAt(4)!;
    expect(first.position.equals(last.position)).toBe(true);
    expect(first.quaternion.angleTo(last.quaternion)).toBeCloseTo(Math.PI);
    route.timeline = {
      duration_seconds: 4,
      camera_progress: route.timeline.camera_progress,
    };
    expect(createProjectTimeline({ ...route }).poseAt(2)).toBeNull();
  },
);

it("keeps the complete orientation continuous across the former pole threshold", () => {
  const pose = (horizontal: number) => {
    const route = createTrajectory({
      kind: "follow_path",
      direction: "forward",
    });
    route.timeline = {
      duration_seconds: 4,
      camera_progress: null,
      aim: {
        kind: "camera_aim",
        keys: [
          {
            id: "ahead",
            time_seconds: 0,
            aim: { kind: "look_at_point", scene_point_id: "ahead" },
            target_position: [0, 0, -1],
          },
          {
            id: "above",
            time_seconds: 4,
            aim: { kind: "look_at_point", scene_point_id: "above" },
            target_position: [horizontal, 1, 0],
          },
        ],
      },
    };
    return createProjectTimeline(route).poseAt(4)!.quaternion;
  };
  expect(pose(0.0000999).angleTo(pose(0.0001001))).toBeLessThan(0.001);
  expect(pose(0).angleTo(pose(0.0000001))).toBeLessThan(0.001);
});
