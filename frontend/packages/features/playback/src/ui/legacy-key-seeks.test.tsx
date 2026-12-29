// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  createProjectTimeline,
  getProjectClock,
} from "@camera-path/trajectory-math";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { TimelineLane } from "@camera-path/ui-kit/timeline/timeline-lane";
import { PlaybackTimelineTracks } from "./playback-timeline-tracks";

// From compile_project on a 10 m spline with a held speed change at 50%.
const steps = [
  { id: "start", path_position: 0, yaw: -5, bokeh: 1 },
  { id: "old", path_position: 0.003, yaw: 0, bokeh: 2 },
  { id: "step", path_position: 0.54, yaw: 30, bokeh: 8 },
  { id: "near", path_position: 0.540000000000001, yaw: 60, bokeh: 11 },
  { id: "end", path_position: 1, yaw: 90, bokeh: 12 },
];
const route: CompiledTrajectory = {
  project_id: "step-clock",
  revision: 0,
  total_length: 10,
  duration_seconds: 6.249999999999999,
  position_segments: [
    {
      source_segment_id: "route",
      p0: [0, 0, 0],
      p1: [
        3.3333333333333326, -2.9605947323337506e-16, -2.9605947323337506e-16,
      ],
      p2: [6.66666666666667, -1.0815762265522758e-16, -1.9834802622232323e-16],
      p3: [10, 0, 0],
      length: 10,
    },
  ],
  arc_length_table: [
    { segment_index: 0, t: 0, distance: 0 },
    { segment_index: 0, t: 1, distance: 10 },
  ],
  motion_profile: {
    default_speed: 1,
    keyframes: [
      { id: "slow", path_position: 0, speed: 1, interpolation_to_next: "hold" },
      {
        id: "fast",
        path_position: 0.5,
        speed: 4,
        interpolation_to_next: "hold",
      },
    ],
  },
  camera_track: {
    default_aim: { kind: "follow_path", direction: "forward" },
    default_orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
    keyframes: [],
    orientation_keyframes: steps.map(({ id, path_position, yaw }) => ({
      id,
      path_position,
      orientation: { yaw_deg: yaw, pitch_deg: 0, roll_deg: 0 },
      interpolation_to_next: "hold",
    })),
    depth_of_field_keyframes: steps.map(({ id, path_position, bokeh }) => ({
      id,
      path_position,
      focus: { kind: "center_weighted_9" },
      focus_range_scale: 0.25,
      bokeh_scale: bokeh,
    })),
    world_up: [0, 1, 0],
  },
  warnings: [],
};

afterEach(cleanup);

it("round-trips an off-grid legacy step without moving its elapsed time or crossing a nearby step", () => {
  const timeline = createProjectTimeline(route);
  const at = timeline.secondsAtLegacyProgress(0.54);
  const nearProgress = 0.540000000000001;
  const near = timeline.secondsAtLegacyProgress(nearProgress);
  expect(at).toBe(5.100538809932844);
  expect(near).toBeGreaterThan(at);
  // The preceding and following floats around this key remain ordinary scrubs.
  const before = 5.100538809932843;
  const after = 5.100538809932845;
  expect(after).toBeLessThan(near);
  expect(timeline.at(before)).toMatchObject({
    elapsed: before,
    orientation: { yaw_deg: 0 },
    depthOfField: { bokeh_scale: 2 },
  });
  const keyed = timeline.at(at);
  expect(keyed).toMatchObject({
    elapsed: at,
    pathPosition: 0.54,
    cameraProgress: 0.54,
    orientation: { yaw_deg: 30 },
    depthOfField: { bokeh_scale: 8 },
  });
  expect(keyed.pose?.position.x).toBeCloseTo(5.4, 12);
  expect(timeline.at(after)).toMatchObject({
    elapsed: after,
    orientation: { yaw_deg: 30 },
    depthOfField: { bokeh_scale: 8 },
  });
  expect(timeline.at(near)).toMatchObject({
    elapsed: near,
    pathPosition: nearProgress,
    orientation: { yaw_deg: 60 },
    depthOfField: { bokeh_scale: 11 },
  });
  const end = timeline.at(timeline.duration);
  expect(end).toMatchObject({
    elapsed: timeline.duration,
    pathPosition: 1,
    orientation: { yaw_deg: 90 },
    depthOfField: { bokeh_scale: 12 },
  });
  expect(timeline.at(timeline.duration + 1)).toEqual(end);
  expect(timeline.at(at)).toEqual(keyed);
  expect(timeline.at(-1)).toMatchObject({
    elapsed: 0,
    pathPosition: 0,
    orientation: { yaw_deg: -5 },
    depthOfField: { bokeh_scale: 1 },
  });
});

it("does not activate a step when the immediately preceding elapsed float rounds up to it", () => {
  const timeline = createProjectTimeline(route);
  const at = timeline.secondsAtLegacyProgress(0.003);
  const before = 0.029985944088708413;
  expect(at).toBe(0.029985944088708416);
  expect(timeline.at(before)).toMatchObject({
    elapsed: before,
    orientation: { yaw_deg: -5 },
    depthOfField: { bokeh_scale: 1 },
  });
  expect(timeline.at(at)).toMatchObject({
    elapsed: at,
    pathPosition: 0.003,
    orientation: { yaw_deg: 0 },
    depthOfField: { bokeh_scale: 2 },
  });
});

it("keeps the explicit camera position separate from a legacy orientation step", () => {
  const timeline = createProjectTimeline({
    ...route,
    timeline: {
      duration_seconds: route.duration_seconds,
      camera_progress: {
        kind: "camera_progress",
        keys: [
          {
            id: "hold",
            time_seconds: 0,
            progress: 0.25,
            interpolation_to_next: "hold",
          },
          { id: "finish", time_seconds: route.duration_seconds, progress: 1 },
        ],
      },
    },
  });
  const keyed = timeline.at(timeline.secondsAtLegacyProgress(0.54));
  expect(keyed).toMatchObject({
    pathPosition: 0.54,
    cameraProgress: 0.25,
    orientation: { yaw_deg: 30 },
  });
  expect(keyed.pose?.position.x).toBeCloseTo(2.5, 12);
  expect(timeline.cameraAt(keyed.elapsed).pose?.quaternion).toEqual(
    keyed.pose?.quaternion,
  );
});

it("does not offer a legacy key whose elapsed float also maps to a later position", () => {
  const later = 0.5400000000000001;
  const keys = route.camera_track.depth_of_field_keyframes;
  const timeline = createProjectTimeline({
    ...route,
    camera_track: {
      ...route.camera_track,
      depth_of_field_keyframes: [
        ...keys.slice(0, 3),
        { ...keys[2], id: "same-second", path_position: later, bokeh_scale: 9 },
        ...keys.slice(3),
      ],
    },
  });
  const second = timeline.secondsAtLegacyProgress(0.54);
  expect(timeline.secondsAtLegacyProgress(later)).toBe(second);
  expect(timeline.seekableSecondsAtLegacyProgress(0.54)).toBeNull();
  expect(timeline.seekableSecondsAtLegacyProgress(later)).toBe(second);
  expect(timeline.depthOfFieldAt(second)?.bokeh_scale).toBe(9);
});

it("keeps a legacy rail but never puts an unreachable key at the playable endpoint", () => {
  const natural = getProjectClock(route).secondsAtLegacyProgress(0.5);
  expect(natural).toBe(4.997657348118069);
  const onSeek = vi.fn(createProjectTimeline(route).at);
  const renderAtDuration = (duration: number, onlyFast = false) => (
    <PlaybackTimelineTracks
      trajectory={{ ...route, timeline: { duration_seconds: duration } }}
      implicitProgress={false}
      elapsed={0}
      onSeek={onSeek}
      readOnly={false}
    >
      <TimelineLane
        track={{
          id: "speed",
          title: "Speed",
          summary: "Legacy speed keys",
          color: "var(--chart-speed)",
          height: 24,
          lineY: 12,
          emptyState: null,
          renderMarker: () => null,
          keyframes: route.motion_profile.keyframes
            .filter(({ id }) => !onlyFast || id === "fast")
            .map(({ id, path_position, speed }) => ({
              id,
              pathPosition: path_position,
              ariaLabel: `Speed ${speed} m/s`,
              tooltip: `Speed ${speed} m/s`,
            })),
        }}
      />
      <TimelineLane
        track={{
          id: "focus",
          title: "Depth of field",
          summary: "Legacy focus",
          color: "var(--chart-dof)",
          height: 24,
          lineY: 12,
          emptyState: null,
          renderMarker: () => null,
          keyframes: [
            {
              id: "step",
              pathPosition: 0.54,
              ariaLabel: "Focus step",
              tooltip: "Bokeh 8",
            },
          ],
        }}
      />
    </PlaybackTimelineTracks>
  );
  const { rerender } = render(renderAtDuration(2));
  const speedLane = () =>
    within(screen.getByRole("region", { name: "Speed track" }));
  expect(speedLane().queryByRole("button", { name: "Speed 4 m/s" })).toBeNull();
  fireEvent.click(speedLane().getByRole("button", { name: "Speed 1 m/s" }));
  expect(onSeek.mock.calls).toEqual([[0]]);

  rerender(renderAtDuration(2, true));
  expect(speedLane().queryAllByRole("button")).toEqual([]);
  expect(onSeek.mock.calls).toEqual([[0]]);

  rerender(renderAtDuration(4.997657348118068, true));
  expect(speedLane().queryAllByRole("button")).toEqual([]);

  rerender(renderAtDuration(natural, true));
  const endpoint = speedLane().getByRole("button", { name: "Speed 4 m/s" });
  expect(endpoint.style.left).toBe("100%");
  fireEvent.click(endpoint);
  expect(onSeek.mock.calls).toEqual([[0], [natural]]);

  rerender(renderAtDuration(route.duration_seconds));
  const focus = screen.getByRole("button", { name: "Focus step" });
  fireEvent.click(focus);
  expect(onSeek).toHaveBeenLastCalledWith(5.100538809932844);
  expect(onSeek.mock.results.at(-1)?.value).toMatchObject({
    depthOfField: { bokeh_scale: 8 },
    orientation: { yaw_deg: 30 },
  });
});
