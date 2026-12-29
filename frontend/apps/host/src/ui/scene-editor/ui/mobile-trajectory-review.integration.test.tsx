// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { MobilePointOverlay } from "@camera-path/feature-anchors/mobile/mobile-point-overlay";
import { CameraModeToggle } from "@camera-path/feature-camera-view/ui/camera-mode-toggle";
import { slots as playback } from "@camera-path/feature-playback";
import { ViewportProvider } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { Slot, SlotProvider } from "@camera-path/slots";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import type {
  CompiledTrajectory,
  PendingCommentSceneDiffs,
  ProjectedCompiledTrajectory,
} from "@camera-path/types/api";
import { ProjectScene } from "@host/ui/project-workspace/ui/project-scene";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SceneReviewControls } from "./scene-review-controls";

vi.mock("@camera-path/api/identity/auth-provider", () => ({
  useAuth: () => ({ canEdit: true, userId: "editor" }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => true,
}));
vi.mock("@camera-path/api/resources/use-compiled-trajectory-resource", () => ({
  useCompiledTrajectoryResource: () => ({ data: { data: savedTrajectory } }),
}));
vi.mock("@camera-path/api/resources/use-lidar-timeline-resource", () => ({
  useLidarTimelineResource: () => ({
    projectId: "project",
    data: {
      data: { lidar_keyframe: { id: "saved-lidar" } },
      headers: new Headers({ ETag: '"3"' }),
    },
  }),
}));
vi.mock("@host/ui/project-workspace/ui/scene-viewport-container", () => ({
  SceneViewportContainer: () => null,
}));
vi.mock("@camera-path/api/resources/use-comment-pins", () => ({
  useCommentPins: () => ({
    data: {
      status: 200,
      data: [
        { id: "pin", text: "Review route", position: [1, 0, 0] },
        { id: "ordinary", text: "Ordinary comment", position: [1, 0, 0] },
      ],
    },
  }),
}));
vi.mock("@camera-path/api/resources/use-comment-thread", () => ({
  useCommentThread: () => ({}),
}));
vi.mock("@camera-path/api/resources/use-scene-models", () => ({
  useSceneModels: () => ({}),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const route = (z: number): CompiledTrajectory => ({
  project_id: "project",
  revision: 3,
  position_segments: [
    {
      source_segment_id: "segment",
      p0: [0, 0, z],
      p1: [1, 0, z],
      p2: [2, 0, z],
      p3: [3, 0, z],
      length: 3,
    },
  ],
  arc_length_table: [],
  total_length: 3,
  duration_seconds: 3,
  motion_profile: { default_speed: 1, keyframes: [] },
  camera_track: {
    default_aim: { kind: "follow_path" },
    keyframes: [],
    default_orientation: {},
    orientation_keyframes: [],
    depth_of_field_keyframes: [],
    world_up: [0, 1, 0],
  },
});
const savedTrajectory = route(4);

function Controls() {
  const { trajectory } = useDisplayedTrajectory();
  return (
    <>
      <CameraModeToggle
        trajectoryAvailable={!!trajectory?.position_segments.length}
        onModeChange={() => {}}
      />
      <Slot name="project.root" />
      <ProjectScene
        rendererBackend="webgl"
        bottomOverlayHeight={0}
        bottomOverlayRef={null}
      />
    </>
  );
}
function mount(before: ProjectedCompiledTrajectory = route(4), pin = "pin") {
  const fetch = vi.fn(() => {
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient();
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const selection = { kind: "comment", id: pin } as const;
  const base = { etag: '"3"', objects: [] };
  const access = {
    projectId: "project",
    signal: new AbortController().signal,
    isCurrent: () => true,
  };
  const discovery = {
    scene_revision: 3,
    protected_object_ids: [],
    proposals: [
      {
        pin_id: "earlier-peer",
        proposal_id: "route-proposal",
        pin_ids: ["earlier-peer", "pin"],
        revision: 1,
        state: "draft",
        receipt: null,
        operations: [
          {
            op: "set_trajectory",
            segments: [
              { kind: "spline", id: "segment", anchor_ids: ["a", "b"] },
            ],
          },
        ],
        camera_projection: {
          scene_revision: 3,
          trajectory: { before, after: route(0) },
          pipeline: null,
        },
      },
    ],
  } satisfies PendingCommentSceneDiffs;
  actions.connectSceneReview("project", () => base);
  actions.selectMobilePoint(selection);
  actions.recordPendingSceneProposalPins(discovery, access);
  expect(
    actions.providePendingScenePreview(base, discovery, new Map(), access),
  ).toBe(true);
  render(
    <QueryClientProvider client={client}>
      <ResourceScopeProvider projectId="project">
        <EditorStoreProvider store={store}>
          <EditorActionsProvider actions={actions}>
            <SlotProvider features={[playback]}>
              <ViewportProvider>
                <MobilePointOverlay />
                <SceneReviewControls review={null} />
                <Controls />
              </ViewportProvider>
            </SlotProvider>
          </EditorActionsProvider>
        </EditorStoreProvider>
      </ResourceScopeProvider>
    </QueryClientProvider>,
  );
  const inspect = () => ({
    selection: store.getState().mobilePointSelection,
    before: store.getState().pendingScenePreview?.before,
    z: store.getState().pendingScenePreview?.presentation.trajectory
      ?.position_segments[0]?.p0[2],
    camera: store.getState().camera.cameraMode,
    playing: store.getState().playback.playing,
    sheet: !!document.querySelector(".mobile-point-sheet"),
  });
  return { actions, fetch, inspect, selection };
}
const button = (name: string) =>
  screen.getByRole<HTMLButtonElement>("button", { name });
const tap = (name: string) => fireEvent.click(button(name));

it.each(["View from trajectory camera", "Play"] as const)(
  "keeps saved Before and the exact mobile proposal when tapping %s",
  (control) => {
    const { inspect, selection, fetch } = mount();
    tap("Before");
    expect(inspect()).toMatchObject({
      selection,
      before: selection,
      z: 4,
      sheet: true,
    });
    tap(control);
    expect(inspect()).toEqual({
      selection,
      before: selection,
      z: 4,
      sheet: false,
      camera: control === "Play" ? "orbit" : "trajectory",
      playing: control === "Play",
    });
    expect(button("Before").getAttribute("aria-pressed")).toBe("true");
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("keeps empty Before idle with no panel despite saved tracks, and restores displayed After", () => {
  const { inspect, selection, fetch } = mount({
    ...route(4),
    position_segments: [],
    total_length: 0,
    duration_seconds: 0,
    lidar_timeline: { lidar_keyframe: null },
  });
  tap("Before");
  expect(button("View from trajectory camera").disabled).toBe(true);
  expect(
    screen.queryByRole("slider", { name: "Playback position" }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: /^Play$/ })).toBeNull();
  expect(document.querySelector("[data-project-timeline]")).toBeNull();
  expect(inspect()).toMatchObject({
    selection,
    before: selection,
    z: undefined,
    camera: "orbit",
    playing: false,
  });
  tap("After");
  expect(inspect()).toMatchObject({
    selection,
    before: null,
    z: 0,
    camera: "orbit",
    playing: false,
  });
  expect(button("View from trajectory camera").disabled).toBe(false);
  expect(button("Play").disabled).toBe(false);
  tap("Expand timeline");
  expect(screen.getByText("Read-only comparison")).toBeTruthy();
  expect(inspect()).toMatchObject({
    selection,
    camera: "orbit",
    playing: false,
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["View from trajectory camera", "Play"] as const)(
  "still closes an ordinary mobile comment when tapping %s with another pin's route",
  (control) => {
    const { inspect, selection } = mount(route(4), "ordinary");
    expect(inspect()).toMatchObject({ selection, sheet: true });
    tap(control);
    expect(inspect()).toMatchObject({ selection: null, sheet: false });
  },
);

it("lets the reviewer change sides and explicitly close while the sheet is hidden", () => {
  const { inspect, selection, fetch } = mount();
  tap("Before");
  tap("View from trajectory camera");
  tap("Play");
  tap("After");
  expect(inspect()).toEqual({
    selection,
    before: null,
    z: 0,
    camera: "trajectory",
    playing: false,
    sheet: false,
  });
  tap("Close review");
  expect(inspect()).toMatchObject({
    selection: null,
    before: null,
    sheet: false,
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("exits camera and playback when switching to an empty Before from the compact review", () => {
  const { inspect, selection, fetch } = mount({
    ...route(4),
    position_segments: [],
    total_length: 0,
    duration_seconds: 0,
  });
  tap("View from trajectory camera");
  tap("Play");
  tap("Before");
  expect(inspect()).toEqual({
    selection,
    before: selection,
    z: undefined,
    camera: "orbit",
    playing: false,
    sheet: true,
  });
  tap("After");
  expect(inspect()).toMatchObject({
    selection,
    before: null,
    z: 0,
    camera: "orbit",
    playing: false,
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("leaves the review when a tool takes over even while the sheet is hidden", () => {
  const { actions, inspect } = mount();
  tap("Before");
  tap("Play");
  act(() => actions.setActiveTool("comment"));
  expect(inspect()).toMatchObject({
    selection: null,
    before: null,
    sheet: false,
  });
});
