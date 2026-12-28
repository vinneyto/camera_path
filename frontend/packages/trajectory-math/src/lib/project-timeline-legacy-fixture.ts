import type { CompiledTrajectory } from "@camera-path/types/trajectory";

export const legacyFixture: CompiledTrajectory = {
  project_id: "variable-speed",
  revision: 1,
  total_length: 10,
  duration_seconds: 7.3,
  position_segments: [
    {
      source_segment_id: "route",
      p0: [0, 0, 0],
      p1: [1, 0, 2],
      p2: [6, 3, 0],
      p3: [8, 0, 0],
      length: 10,
    },
  ],
  arc_length_table: [
    { segment_index: 0, t: 0, distance: 0 },
    { segment_index: 0, t: 0.5, distance: 4.7 },
    { segment_index: 0, t: 1, distance: 10 },
  ],
  motion_profile: {
    default_speed: 1.6,
    keyframes: [
      {
        id: "slow",
        path_position: 0.18,
        speed: 0.35,
        interpolation_to_next: "hold",
      },
      {
        id: "fast",
        path_position: 0.56,
        speed: 4.2,
        interpolation_to_next: "smoothstep",
      },
      {
        id: "steady",
        path_position: 0.87,
        speed: 2,
        interpolation_to_next: "linear",
      },
    ],
  },
  camera_track: {
    default_aim: { kind: "follow_path", direction: "forward" },
    default_orientation: { yaw_deg: 3, pitch_deg: -9, roll_deg: 8 },
    world_up: [0, 1, 0],
    keyframes: [
      {
        id: "aim",
        path_position: 0.49,
        aim: {
          kind: "look_at_point",
          scene_point_id: "point",
          position: [12, 4, -2],
        },
        interpolation_to_next: "smoothstep",
      },
    ],
    orientation_keyframes: [
      {
        id: "tilt",
        path_position: 0.24,
        orientation: { yaw_deg: 17, pitch_deg: -8, roll_deg: 2 },
        interpolation_to_next: "smoothstep",
      },
      {
        id: "level",
        path_position: 0.71,
        orientation: { yaw_deg: -16, pitch_deg: 4, roll_deg: 4 },
        interpolation_to_next: "hold",
      },
    ],
    depth_of_field_keyframes: [
      {
        id: "soft",
        path_position: 0.24,
        focus: { kind: "center_weighted_9" },
        focus_range_scale: 0.3,
        bokeh_scale: 5,
      },
      {
        id: "sharp",
        path_position: 0.71,
        focus: {
          kind: "scene_point",
          scene_point_id: "point",
          position: [12, 4, -2],
        },
        focus_range_scale: 0.1,
        bokeh_scale: 2,
      },
    ],
  },
  warnings: [],
};
