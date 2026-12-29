import { describe, expect, it } from "vitest";

import type { CompiledTrajectory } from "@camera-path/types/trajectory";

import { evaluateCameraOrientation } from "@camera-path/trajectory-math/lib/evaluate-camera-orientation";

function createTrajectory(): CompiledTrajectory {
  return {
    project_id: "project",
    revision: 1,
    position_segments: [],
    arc_length_table: [],
    total_length: 0,
    duration_seconds: 0,
    motion_profile: { default_speed: 1, keyframes: [] },
    camera_track: {
      depth_of_field_keyframes: [],
      default_aim: { kind: "follow_path", direction: "forward" },
      keyframes: [],
      default_orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
      orientation_keyframes: [],
      world_up: [0, 1, 0],
    },
    warnings: [],
  };
}

describe("evaluateCameraOrientation", () => {
  it("returns the default orientation without keyframes", () => {
    const trajectory = createTrajectory();
    trajectory.camera_track.default_orientation = {
      yaw_deg: 2,
      pitch_deg: 3,
      roll_deg: 4,
    };

    expect(evaluateCameraOrientation(trajectory, 0.5)).toEqual({
      yaw_deg: 2,
      pitch_deg: 3,
      roll_deg: 4,
    });
  });

  it("interpolates unwrapped degrees instead of taking a shortest quaternion path", () => {
    const trajectory = createTrajectory();
    trajectory.camera_track.orientation_keyframes = [
      {
        id: "start",
        path_position: 0,
        orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
        interpolation_to_next: "linear",
      },
      {
        id: "end",
        path_position: 1,
        orientation: { yaw_deg: 360, pitch_deg: -20, roll_deg: 10 },
        interpolation_to_next: "linear",
      },
    ];

    expect(evaluateCameraOrientation(trajectory, 0.5)).toEqual({
      yaw_deg: 180,
      pitch_deg: -10,
      roll_deg: 5,
    });
  });

  it("jumps to the next value at the end of a hold segment", () => {
    const trajectory = createTrajectory();
    trajectory.camera_track.orientation_keyframes = [
      {
        id: "start",
        path_position: 0,
        orientation: { yaw_deg: 10, pitch_deg: 0, roll_deg: 0 },
        interpolation_to_next: "hold",
      },
      {
        id: "end",
        path_position: 0.5,
        orientation: { yaw_deg: 20, pitch_deg: 0, roll_deg: 0 },
        interpolation_to_next: "linear",
      },
    ];

    expect(evaluateCameraOrientation(trajectory, 0.499).yaw_deg).toBe(10);
    expect(evaluateCameraOrientation(trajectory, 0.5).yaw_deg).toBe(20);
  });

  it("preserves hold ordering for coincident keys and clamped endpoints", () => {
    const trajectory = createTrajectory();
    trajectory.camera_track.orientation_keyframes = [
      [0, 10],
      [0, 20],
      [0.5, 30],
      [0.5, 40],
      [1, 50],
      [1, 60],
    ].map(([path_position, yaw_deg], index) => ({
      id: `hold-${index}`,
      path_position,
      orientation: { yaw_deg, pitch_deg: 0, roll_deg: 0 },
      interpolation_to_next: "hold" as const,
    }));

    for (const [position, yaw] of [
      [-1, 20],
      [0, 20],
      [0.49999999999999994, 20],
      [0.5, 30],
      [0.5000000000000001, 40],
      [0.9999999999999999, 40],
      [1, 50],
      [2, 50],
    ]) {
      expect(evaluateCameraOrientation(trajectory, position).yaw_deg).toBe(yaw);
    }
  });
});
