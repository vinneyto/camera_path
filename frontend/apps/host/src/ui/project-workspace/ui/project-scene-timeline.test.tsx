// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { slots as playback } from "@camera-path/feature-playback";
import { Slot, SlotProvider } from "@camera-path/slots";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import type {
  CompiledProjectTimeline,
  LidarTimeline,
} from "@camera-path/types/api";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
import { ProjectScene } from "./project-scene";
import { ProjectWorkspace } from "./project-workspace";

const display = vi.hoisted(() => ({
  trajectory: undefined as CompiledTrajectory | undefined,
  etag: '"1"',
  saved: null as LidarTimeline["lidar_keyframe"],
  preview: undefined as LidarTimeline | undefined,
}));
vi.mock("@camera-path/api/resources/use-displayed-trajectory", () => ({
  useDisplayedTrajectory: () => ({
    trajectory: display.trajectory,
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
vi.mock("@camera-path/api/project", () => ({
  useCompiledTrajectoryQuery: () => ({}),
  useProjectQuery: () => ({ data: { id: "p", name: "Fixture", revision: 1 } }),
}));
vi.mock("@camera-path/api/project/use-project-updates", () => ({
  useProjectUpdates: () => {},
}));
vi.mock("@camera-path/api/resources/use-comment-updates", () => ({
  useCommentUpdates: () => {},
}));
vi.mock("@camera-path/store", async (original) => ({
  ...(await original<typeof import("@camera-path/store")>()),
  useUserSettings: () => ({ ready: true, webGpuTileRenderer: false }),
}));
vi.mock("./project-comment-route", () => ({ ProjectCommentRoute: () => null }));
vi.mock("./project-header", () => ({ ProjectHeader: () => null }));
vi.mock("./scene-viewport-container", () => ({
  SceneViewportContainer: ({
    bottomOverlayHeight,
  }: {
    bottomOverlayHeight: number;
  }) => (
    <div data-testid="viewport" data-viewport-inset={bottomOverlayHeight} />
  ),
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  display.trajectory = undefined;
  display.etag = '"1"';
  display.saved = null;
  display.preview = undefined;
});

function mount(
  setup?: (actions: ReturnType<typeof createEditorActions>) => void,
) {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const measure = vi.fn<(element: HTMLDivElement | null) => void>();
  setup?.(actions);
  const scene = () => (
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <SlotProvider features={[playback]}>
          <Slot name="project.root" />
          <ProjectScene
            rendererBackend="webgl"
            bottomOverlayHeight={0}
            bottomOverlayRef={measure}
          />
        </SlotProvider>
      </EditorActionsProvider>
    </EditorStoreProvider>
  );
  const { rerender } = render(scene());
  return { store, actions, measure, refresh: () => rerender(scene()) };
}

const panel = () =>
  document.querySelector<HTMLElement>("[data-project-timeline]");
const button = (name: string) =>
  screen.getByRole("button", { name, exact: true });
const click = (name: string) => fireEvent.click(button(name));

it("does not mount or measure a timeline before any tracks are available", () => {
  const { measure } = mount();
  expect(screen.getByTestId("viewport")).toBeTruthy();
  expect(panel()).toBeNull();
  expect(measure).not.toHaveBeenCalled();
});

it("keeps only Pause available to cancel admitted playback while static presence is unresolved", () => {
  display.trajectory = emptyTrajectory;
  display.etag = '"0"';
  display.saved = { id: "old-lidar" };
  const { measure, store } = mount((actions) => {
    actions.setPlaybackFrame({ elapsed: 3, pathPosition: 0 });
    actions.setPlaying(true);
  });
  const pause = button("Pause");
  expect(panel()).toBeNull();
  expect(measure).not.toHaveBeenCalled();
  expect(screen.getAllByRole("button")).toEqual([pause]);
  expect(screen.queryByRole("slider")).toBeNull();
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
  expect(screen.queryByRole("button")).toBeNull();
});

it("uses explicit proposal absence rather than the saved last track until the presentation changes", () => {
  display.trajectory = emptyTrajectory;
  display.saved = { id: "saved-lidar" };
  const { measure, refresh } = mount();
  expect(panel()).not.toBeNull();
  display.preview = { lidar_keyframe: null };
  refresh();
  expect(panel()).toBeNull();
  expect(measure.mock.lastCall?.[0]).toBeNull();
  display.preview = undefined;
  refresh();
  expect(panel()).not.toBeNull();
});

it("keeps a visibility-only timeline compact until expanded, with one continuous clock", () => {
  let now = 1000;
  let requestId = 0;
  const queued = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    queued.set(++requestId, callback);
    return requestId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => queued.delete(id));
  const advance = (milliseconds: number) => {
    now += milliseconds;
    expect(queued.size).toBe(1);
    const callbacks = [...queued.values()];
    queued.clear();
    act(() => callbacks.forEach((callback) => callback(now)));
  };
  const visibilityOnly: CompiledProjectTimeline = {
    duration_seconds: 10,
    camera_progress: null,
    visibility_tracks: [
      {
        property: "visible",
        target: { kind: "group", id: "assembly" },
        keys: [
          { id: "hide", time_seconds: 2, value: false },
          { id: "show", time_seconds: 6, value: true },
        ],
      },
    ],
  };
  display.trajectory = emptyTrajectory;
  const { measure, refresh, store } = mount((actions) => {
    actions.selectObject({ id: "assembly" });
  });
  expect(panel()).toBeNull();
  expect(measure).not.toHaveBeenCalled();

  display.trajectory = { ...emptyTrajectory, timeline: visibilityOnly };
  refresh();
  const timeline = panel()!;
  expect(measure.mock.lastCall?.[0]).toBe(timeline);
  const rows = () =>
    within(timeline).queryByRole("region", {
      name: "Visibility · group assembly track",
    });
  expect(
    rows(),
    "track rows must not mount in the default compact panel",
  ).toBeNull();
  expect(within(timeline).getAllByRole("button")).toEqual([
    button("Play"),
    button("Expand timeline"),
  ]);
  const toggle = button("Expand timeline");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByText("0.0 / 10.0 s")).toBeTruthy();
  const scrubber = screen.getByRole<HTMLInputElement>("slider", {
    name: "Playback position",
  });
  fireEvent.change(scrubber, { target: { value: "3.25" } });
  expect(store.getState().playback.elapsed).toBe(3.25);

  click("Expand timeline");
  expect(button("Collapse timeline")).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(rows()).not.toBeNull();
  expect(store.getState().playback.elapsed).toBe(3.25);
  expect(
    screen.queryByRole("button", { name: /add|remove|save|settings/i }),
  ).toBeNull();
  expect(screen.queryByRole("spinbutton")).toBeNull();
  click("6 s · Show");
  expect(store.getState().playback.elapsed).toBe(6);
  click("2 s · Hide");
  expect(store.getState().playback.elapsed).toBe(2);
  click("Restart");
  expect(store.getState().playback.elapsed).toBe(0);
  click("Play");
  expect(store.getState().sceneInteraction.selectedTarget).toEqual({
    kind: "object",
    id: "assembly",
  });
  const before = store.getState();
  advance(1250);
  const activeRequest = requestId;
  const attachedRows = rows()!;
  click("Collapse timeline");
  expect(attachedRows.isConnected).toBe(false);
  expect(screen.queryByRole("button", { name: "Restart" })).toBeNull();
  expect(button("Expand timeline")).toBe(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(button("Pause")).toBeTruthy();
  expect(scrubber.value).toBe("1.25");
  expect(queued.has(activeRequest)).toBe(true);
  advance(500);
  const nextRequest = requestId;
  const beforeExpand = store.getState().playback;
  click("Expand timeline");
  expect(queued.has(nextRequest)).toBe(true);
  expect(beforeExpand).toMatchObject({ elapsed: 1.75, playing: true });
  expect(store.getState().playback).toBe(beforeExpand);
  advance(250);
  expect(store.getState().playback.elapsed).toBe(2);
  expect(store.getState().sceneInteraction).toBe(before.sceneInteraction);
  expect(store.getState().camera).toBe(before.camera);
  expect(store.getState().tool).toBe(before.tool);
  expect(panel()).toBe(timeline);

  display.trajectory = {
    ...emptyTrajectory,
    timeline: {
      duration_seconds: 10,
      camera_progress: null,
      stale_visibility_tracks: visibilityOnly.visibility_tracks,
    },
  };
  refresh();
  expect(panel()).toBeNull();
  expect(measure.mock.lastCall?.[0]).toBeNull();
  expect(store.getState().playback.playing).toBe(false);

  display.trajectory = { ...emptyTrajectory, timeline: visibilityOnly };
  refresh();
  expect(button("Play")).toBeTruthy();
  expect(button("Expand timeline").getAttribute("aria-expanded")).toBe("false");
  expect(store.getState().playback.playing).toBe(false);
});

it("keeps timeline disclosure independent of route selection", () => {
  display.trajectory = {
    ...emptyTrajectory,
    total_length: 3,
    position_segments: [
      {
        source_segment_id: "route",
        p0: [0, 0, 0],
        p1: [1, 0, 0],
        p2: [2, 0, 0],
        p3: [3, 0, 0],
        length: 3,
      },
    ],
    timeline: {
      duration_seconds: 10,
      camera_progress: {
        kind: "camera_progress",
        keys: [{ id: "motion", time_seconds: 4, progress: 0.6 }],
      },
    },
  };
  const { store, actions } = mount((actions) =>
    actions.selectObject({ id: "mesh" }),
  );
  click("Expand timeline");
  expect(store.getState().sceneInteraction.selectedTarget).toEqual({
    kind: "object",
    id: "mesh",
  });
  click("4 s · 0.6");
  expect(store.getState().playback.elapsed).toBe(4);

  act(() => actions.selectObject({ id: trajectoryObjectId }));
  const selected = store.getState();
  expect(selected.sceneInteraction.selectedTarget).toEqual({
    kind: "object",
    id: trajectoryObjectId,
  });
  click("Collapse timeline");
  expect(
    screen.queryByRole("heading", { name: "Trajectory controls" }),
  ).toBeNull();
  expect(
    screen.queryByRole("region", { name: "Camera progress track" }),
  ).toBeNull();
  expect(store.getState()).toBe(selected);
});

it("updates the workspace and viewport insets from the same resized panel", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  let resize: () => void = () => {};
  let height = 42;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(notify: () => void) {
        resize = notify;
      }
      observe() {}
      disconnect() {}
    },
  );
  const measure = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(() => new DOMRect(0, 0, 400, height));
  const workspace = () => (
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <SlotProvider features={[playback]}>
          <ProjectWorkspace projectId="p" commentEventsOrigin={null} />
        </SlotProvider>
      </EditorActionsProvider>
    </EditorStoreProvider>
  );
  const inset = () =>
    screen.getByRole("main").style.getPropertyValue("--project-timeline-inset");
  const viewportInset = () =>
    screen.getByTestId("viewport").getAttribute("data-viewport-inset");

  display.trajectory = {
    ...emptyTrajectory,
    timeline: {
      duration_seconds: 10,
      visibility_tracks: [
        {
          property: "visible",
          target: { kind: "group", id: "assembly" },
          keys: [],
        },
      ],
    },
  };
  const { rerender } = render(workspace());
  expect(panel()).not.toBeNull();
  expect(measure.mock.contexts).toContain(panel());
  const compact = inset();
  expect(viewportInset()).toBe("54");

  click("Expand timeline");
  height = 90;
  act(resize);
  expect(inset()).toContain("90px");
  expect(viewportInset()).toBe("102");

  click("Collapse timeline");
  height = 42;
  act(resize);
  expect(inset()).toBe(compact);
  expect(viewportInset()).toBe("54");

  display.trajectory = emptyTrajectory;
  rerender(workspace());
  expect(panel()).toBeNull();
  expect(inset()).toBe("");
  expect(viewportInset()).toBe("0");
});
