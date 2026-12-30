import { Vector3 } from "three";
import { expect, it } from "vitest";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { CompiledTrajectoryObject } from "@camera-path/types/api";
import { createProjectTimeline } from "./create-project-timeline";
import { legacyFixture } from "./project-timeline-legacy-fixture";

const segment = {
  source_segment_id: "arc",
  p0: [0, 0, 0],
  p1: [0, 4, 0],
  p2: [4, 4, 0],
  p3: [4, 0, 0],
  length: 8,
} satisfies CompiledTrajectory["position_segments"][number];
const a: CompiledTrajectoryObject = {
  id: "a",
  name: "A",
  segments: [segment],
  position_segments: [segment],
  total_length: 8,
  arc_length_table: [
    { segment_index: 0, t: 0, distance: 0 },
    { segment_index: 0, t: 0.5, distance: 4 },
    { segment_index: 0, t: 1, distance: 8 },
  ],
};
const b: CompiledTrajectoryObject = {
  ...a,
  id: "b",
  name: "B",
  segments: [
    { p0: [10, 0, 0], p1: [10, 1, 0], p2: [10, 2, 0], p3: [10, 3, 0] },
  ],
  position_segments: [
    {
      source_segment_id: "b",
      p0: [10, 0, 0],
      p1: [10, 1, 0],
      p2: [10, 2, 0],
      p3: [10, 3, 0],
      length: 3,
    },
  ],
  total_length: 3,
  arc_length_table: [
    { segment_index: 0, t: 0, distance: 0 },
    { segment_index: 0, t: 1, distance: 3 },
  ],
};
const noRoute: CompiledTrajectory = {
  ...legacyFixture,
  total_length: 0,
  duration_seconds: 0,
  position_segments: [],
  arc_length_table: [],
  timeline: { duration_seconds: 10, camera_progress: null },
};
it("keeps authored curves independent and interpolates the correct position domain", () => {
  const geometry = { ...noRoute, trajectory_objects: [a, b] };
  expect(createProjectTimeline(geometry).poseAt(2)).toBeNull();
  const timeline = createProjectTimeline({
    ...geometry,
    timeline: {
      duration_seconds: 10,
      camera_progress: null,
      camera_position: {
        kind: "camera_position",
        keys: [
          {
            id: "start",
            time_seconds: 0,
            value: { kind: "trajectory", trajectory_id: "a", u: 0 },
          },
          {
            id: "bend",
            time_seconds: 2,
            value: { kind: "trajectory", trajectory_id: "a", u: 1 },
          },
          {
            id: "world",
            time_seconds: 4,
            value: { kind: "world", position: [6, 0, 0] },
          },
          {
            id: "other",
            time_seconds: 6,
            value: { kind: "trajectory", trajectory_id: "b", u: 1 },
          },
        ],
      },
    },
  });
  expect(timeline.poseAt(1)?.position.toArray()).toEqual([2, 3, 0]);
  expect(timeline.poseAt(3)?.position.toArray()).toEqual([5, 0, 0]);
  expect(timeline.poseAt(5)?.position.toArray()).toEqual([8, 1.5, 0]);
  expect(timeline.poseAt(10)?.position.toArray()).toEqual([10, 3, 0]);
});

it("samples world position, independent quaternion and FOV on the project clock", () => {
  const clock = createProjectTimeline({
    ...noRoute,
    timeline: {
      duration_seconds: 10,
      camera_progress: null,
      camera_position: {
        kind: "camera_position",
        keys: [
          {
            id: "p0",
            time_seconds: 0,
            value: { kind: "world", position: [0, 0, 0] },
          },
          {
            id: "p1",
            time_seconds: 4,
            value: { kind: "world", position: [4, 0, 0] },
          },
        ],
      },
      camera_orientation: {
        kind: "camera_orientation",
        keys: [
          {
            id: "o0",
            time_seconds: 0,
            value: { kind: "quaternion", quaternion: [0, 0, 0, 1] },
          },
          {
            id: "o1",
            time_seconds: 4,
            value: { kind: "quaternion", quaternion: [0, 1, 0, 0] },
          },
        ],
      },
      camera_fov: {
        kind: "camera_fov",
        keys: [
          { id: "f0", time_seconds: 1, fov_degrees: 40 },
          { id: "f1", time_seconds: 3, fov_degrees: 80 },
        ],
      },
    },
  });
  const sample = clock.at(2);
  expect(sample.pose?.position.toArray()).toEqual([2, 0, 0]);
  expect(sample.pose?.quaternion.y).toBeCloseTo(Math.SQRT1_2);
  expect(sample.fov).toBe(60);
  expect(clock.at(9).fov).toBe(80);
  expect(clock.at(2)).toEqual(sample);
});

it("tracks a held look-at target and independently samples a vertical path-facing frame", () => {
  const timeline = createProjectTimeline({
    ...noRoute,
    trajectory_objects: [b],
    timeline: {
      duration_seconds: 10,
      camera_progress: null,
      camera_position: {
        kind: "camera_position",
        keys: [
          {
            id: "p0",
            time_seconds: 0,
            value: { kind: "world", position: [0, 0, 0] },
          },
          {
            id: "p1",
            time_seconds: 4,
            value: { kind: "world", position: [4, 0, 0] },
          },
        ],
      },
      camera_orientation: {
        kind: "camera_orientation",
        keys: [
          {
            id: "o0",
            time_seconds: 0,
            value: { kind: "look_at", target: [0, 0, 0] },
            interpolation_to_next: "hold",
          },
          {
            id: "o1",
            time_seconds: 4,
            value: { kind: "trajectory", trajectory_id: "b", u: 0 },
          },
          {
            id: "o2",
            time_seconds: 6,
            value: { kind: "trajectory", trajectory_id: "b", u: 1 },
          },
        ],
      },
    },
  });
  expect(timeline.poseAt(0)?.quaternion.toArray()).toEqual([0, 0, 0, 1]);
  const look = new Vector3(0, 0, -1).applyQuaternion(
    timeline.poseAt(2)!.quaternion,
  );
  expect(look.x).toBeCloseTo(-1);
  const vertical = new Vector3(0, 0, -1).applyQuaternion(
    timeline.poseAt(5)!.quaternion,
  );
  expect(vertical.y).toBeCloseTo(1);
  expect(timeline.poseAt(5)?.quaternion.length()).toBeCloseTo(1);
});
