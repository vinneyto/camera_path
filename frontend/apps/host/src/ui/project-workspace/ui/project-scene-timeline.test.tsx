// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { slots as playback } from "@camera-path/feature-playback";
import { Slot, SlotProvider } from "@camera-path/slots";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import { ProjectScene } from "./project-scene";
import type { LidarTimeline } from "@camera-path/types/api";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";

const display = vi.hoisted(() => ({
  ready: false,
  etag: '"1"',
  saved: null as LidarTimeline["lidar_keyframe"],
  preview: undefined as LidarTimeline | undefined,
}));
vi.mock("@camera-path/api/resources/use-displayed-trajectory", () => ({
  useDisplayedTrajectory: () => ({
    trajectory: display.ready ? emptyTrajectory : undefined,
    lidarTimeline: display.preview,
    readOnly: !!display.preview,
    error: null,
  }),
}));
vi.mock("@camera-path/api/resources/use-lidar-timeline-resource", () => ({
  useLidarTimelineResource: () => ({
    projectId: "p",
    data: {
      data: { lidar_keyframe: display.saved },
      headers: new Headers({ ETag: display.etag }),
    },
    error: null,
  }),
}));
vi.mock("@camera-path/store/use-scene-review", () => ({
  useSceneReview: () => undefined,
}));
vi.mock("./scene-viewport-container", () => ({
  SceneViewportContainer: () => <div data-testid="viewport" />,
}));
vi.mock("./trajectory-panel-slot", () => ({
  TrajectoryPanelSlot: () => <div data-testid="timeline-panel" />,
}));

const emptyTrajectory: CompiledTrajectory = {
  project_id: "p",
  revision: 1,
  total_length: 0,
  duration_seconds: 0,
  position_segments: [],
  arc_length_table: [],
  warnings: [],
  motion_profile: { default_speed: 1, keyframes: [] },
  camera_track: {
    default_aim: { kind: "follow_path", direction: "forward" },
    default_orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
    keyframes: [],
    orientation_keyframes: [],
    depth_of_field_keyframes: [],
    world_up: [0, 1, 0],
  },
};

afterEach(() => {
  cleanup();
  display.ready = false;
  display.etag = '"1"';
  display.saved = null;
  display.preview = undefined;
});

it("does not mount or measure a timeline before any tracks are available", () => {
  const measure = vi.fn();
  render(
    <SlotProvider features={[]}>
      <ProjectScene
        rendererBackend="webgl"
        bottomOverlayHeight={0}
        bottomOverlayRef={measure}
      />
    </SlotProvider>,
  );
  expect(screen.getByTestId("viewport")).toBeTruthy();
  expect(screen.queryByTestId("timeline-panel")).toBeNull();
  expect(measure).not.toHaveBeenCalled();
});

it("keeps Pause available to cancel admitted playback while static presence is unresolved", () => {
  display.ready = true;
  display.etag = '"0"';
  display.saved = { id: "old-lidar" };
  const store = createEditorStore();
  const actions = createEditorActions(store);
  actions.setPlaybackFrame({ elapsed: 3, pathPosition: 0 });
  actions.setPlaying(true);
  render(
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <SlotProvider features={[playback]}>
          <Slot name="project.root" />
          <ProjectScene
            rendererBackend="webgl"
            bottomOverlayHeight={0}
            bottomOverlayRef={null}
          />
        </SlotProvider>
      </EditorActionsProvider>
    </EditorStoreProvider>,
  );
  const pause = screen.getByRole("button", { name: /^Pause$/ });
  expect(screen.queryByTestId("timeline-panel")).toBeNull();
  expect(store.getState().playback).toEqual({
    elapsed: 3,
    pathPosition: 0,
    playing: true,
  });
  fireEvent.click(pause);
  expect(store.getState().playback).toEqual({
    elapsed: 3,
    pathPosition: 0,
    playing: false,
  });
  expect(screen.queryByRole("button", { name: /^(Play|Pause)$/ })).toBeNull();
});

it("uses explicit proposal absence rather than the saved last track until the presentation changes", () => {
  display.ready = true;
  display.saved = { id: "saved-lidar" };
  const ref = vi.fn<(element: HTMLDivElement | null) => void>();
  const scene = () => (
    <ProjectScene
      rendererBackend="webgl"
      bottomOverlayHeight={0}
      bottomOverlayRef={ref}
    />
  );
  const { rerender } = render(scene());
  expect(screen.getByTestId("timeline-panel")).toBeTruthy();
  display.preview = { lidar_keyframe: null };
  rerender(scene());
  expect(screen.queryByTestId("timeline-panel")).toBeNull();
  expect(ref.mock.lastCall?.[0]).toBeNull();
  display.preview = undefined;
  rerender(scene());
  expect(screen.getByTestId("timeline-panel")).toBeTruthy();
});
