// @vitest-environment happy-dom
import {
  EditorActionsProvider,
  createEditorActions,
  useEditorActions,
} from "@camera-path/actions";
import {
  getGetProjectQueryKey,
  getGetCompiledTrajectoryQueryKey,
  getListCommentPinsQueryKey,
  getListSceneObjectsQueryKey,
  type getProjectResponseSuccess,
  type getCompiledTrajectoryResponseSuccess,
  type listSceneObjectsResponseSuccess,
} from "@camera-path/api/client/generated/client";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { useDesktopCommentPlacement } from "@camera-path/feature-anchors/desktop/use-desktop-comment-placement";
import { resolveSceneObjectTransforms } from "@camera-path/feature-scene-models/scene/resolve-scene-object-transforms";
import { useReportMeshBounds } from "@camera-path/feature-scene-models/scene/use-report-mesh-bounds";
import { PlaybackControls } from "@camera-path/feature-playback/ui/controls";
import {
  getProjectRevision,
  forgetProjectRevision,
  rememberProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { useSubmitCommentThreadMessage } from "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useSurfaceEvents } from "@camera-path/scene-runtime/viewport/use-surface-events";
import type { SceneFrameCapture } from "@camera-path/scene-runtime/viewport/scene-frame-capture";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import {
  useViewportServices,
  ViewportProvider,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { ViewportFrameCapture } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { readViewportPickPresentation } from "@camera-path/render-pipeline";
import { SlotProvider } from "@camera-path/slots";
import {
  ResourceScopeProvider,
  createEditorStore,
  useEditorTool,
} from "@camera-path/store";
import { EditorStoreProvider } from "@camera-path/store/store-provider";
import { createUserSettingsStore } from "@camera-path/store/user-settings-store";
import { UserSettingsStoreProvider } from "@camera-path/store/user-settings-store-provider";
import type {
  PendingCommentSceneDiffs,
  SceneObject,
  ViewportAppearance,
} from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SceneContents } from "./scene-contents";
import { readOrdinaryCommentScope } from "./read-ordinary-comment-scope";
import { FrameTrajectoryContext } from "@camera-path/api/resources/use-displayed-trajectory";
import {
  useContext,
  useLayoutEffect,
  useMemo,
  type ComponentProps,
} from "react";
import { Matrix4 } from "three";
import { useSceneModelSources } from "@camera-path/scene-runtime/surface/ui/scene-surface-provider";
import { sceneModelSourceKey } from "@camera-path/types/scene-model-source-key";
import { useThree } from "@react-three/fiber";

const graphics = vi.hoisted(() => ({
  frames: vi.fn(),
  draw: vi.fn<(visible: boolean) => void>(),
  pick: vi.fn<() => ReturnType<typeof readViewportPickPresentation>>(),
  ready: true,
  mountCapture: false,
  mobile: false,
  cameraX: 0,
  capture: undefined as ViewportFrameCapture | undefined,
  canvas: undefined as HTMLCanvasElement | undefined,
}));

vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => graphics.mobile,
}));

// For visibility, mount the real submitter and observe the native scene's
// mesh membership at the renderer boundary, without a GPU or a frame loop.
vi.mock("@react-three/fiber", async (load) => {
  const { Mesh, PerspectiveCamera, Scene } = await import("three");
  const { viewportTimelinePlacements } =
    await import("@camera-path/scene-runtime/viewport/viewport-timeline-placements");
  const canvas = document.createElement("canvas");
  canvas.getBoundingClientRect = () =>
    new DOMRect(0, 0, canvas.width, canvas.height);
  const scene = new Scene();
  const mesh = new Mesh();
  viewportTimelinePlacements.set(mesh, "model");
  scene.add(mesh);
  graphics.pick.mockImplementation(() => readViewportPickPresentation(scene));
  const renderer = {
    gl: {
      domElement: canvas,
      getContext: () => ({
        isContextLost: () => false,
        getContextAttributes: () => ({ preserveDrawingBuffer: true }),
      }),
      getRenderTarget: () => null,
      render: (drawnScene: typeof scene) => {
        let visible = false;
        drawnScene.traverseVisible((object) => {
          if (object === mesh) visible = true;
        });
        graphics.draw(visible);
      },
    },
    camera: new PerspectiveCamera(),
    scene,
    invalidate: vi.fn(),
  };
  const state = { ...renderer, get: () => renderer, events: {} };
  return {
    ...(await load<typeof import("@react-three/fiber")>()),
    useThree: (select: (s: typeof state) => unknown) => select(state),
    useFrame: (frame: (s: typeof state) => void, priority: number) => {
      if (priority === 1)
        graphics.frames(() => {
          state.camera.position.x = graphics.cameraX;
          state.camera.updateMatrixWorld();
          frame(state);
        });
    },
  };
});
vi.mock("@camera-path/scene-runtime/surface", async (load) => {
  const backend = {
    container: null,
    invalidate: () => {},
    beginViewportVisibility: () => ({
      ready: () => graphics.ready,
      draw: (draw: () => void) => draw(),
      dispose: () => {},
    }),
    dispose: () => {},
  };
  return {
    ...(await load<typeof import("@camera-path/scene-runtime/surface")>()),
    useGaussianRenderingBackend: () => backend,
  };
});
const { captureInputs } = vi.hoisted(() => ({
  captureInputs: vi.fn<(_: ComponentProps<typeof SceneFrameCapture>) => null>(
    () => null,
  ),
}));
vi.mock(
  "@camera-path/scene-runtime/viewport/scene-frame-capture",
  async (load) => {
    const { SceneFrameCapture } =
      await load<
        typeof import("@camera-path/scene-runtime/viewport/scene-frame-capture")
      >();
    return {
      SceneFrameCapture: (props: ComponentProps<typeof SceneFrameCapture>) => {
        captureInputs(props);
        return graphics.mountCapture ? <SceneFrameCapture {...props} /> : null;
      },
    };
  },
);
vi.mock("./scene-hover-effect", () => ({ SceneHoverEffect: () => null }));
vi.mock("./scene-select-effect", () => ({ SceneSelectEffect: () => null }));

const session = {
  user_id: "editor",
  username: "editor",
  session_id: "lease-session",
};
const id = "lease-project";
const otherId = "other-project";
const shape: SceneObject = {
  project_id: id,
  id: "model",
  name: "saved model",
  sort_order: 0,
  library_asset_id: "asset",
  library_asset_file_id: "file",
  format: "glb",
  parent_id: null,
  position: [0, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  visible: true,
  download_url: "/lease-old",
};
const light: SceneObject = {
  ...shape,
  id: "light",
  sort_order: 1,
  library_asset_id: null,
  library_asset_file_id: null,
  format: null,
  download_url: null,
  light: { type: "point", color: "#ffffff", intensity: 1, cast_shadow: false },
};
const discovery: PendingCommentSceneDiffs = {
  scene_revision: 7,
  protected_object_ids: [],
  proposals: [
    {
      state: "draft",
      pin_id: "pin",
      pin_ids: ["pin"],
      proposal_id: "proposal",
      revision: 1,
      receipt: null,
      operations: [
        { op: "set_viewport_background", changes: { light: "#ff0000" } },
        {
          op: "update_model",
          object_id: shape.id,
          changes: { name: "After model", position: [1, 0, 0] },
        },
      ],
    },
  ],
};

function RenderProbe() {
  const { renderObjects, reviewAfter } = useSceneServices();
  const { trajectory, readOnly } = useContext(FrameTrajectoryContext)!;
  const source = useSceneModelSources();
  const object = renderObjects?.find(({ id }) => id === shape.id);
  return (
    <output
      data-file={object?.library_asset_file_id}
      data-preview={reviewAfter?.appearance?.background?.light}
      data-clock={trajectory?.timeline?.duration_seconds}
      data-camera-revision={trajectory?.revision}
      data-route={trajectory?.position_segments[0]?.p0[2]}
      data-read-only={readOnly}
      data-source={source?.id}
      data-source-key={object && sceneModelSourceKey(object)}
    >
      {object?.download_url}
    </output>
  );
}

function CaptureProbe() {
  const { frameCapture } = useViewportServices();
  useLayoutEffect(() => {
    graphics.capture = frameCapture;
  }, [frameCapture]);
  return null;
}

function DesktopContactProbe() {
  const { activeTool } = useEditorTool();
  const { selectDesktopComment } = useEditorActions();
  const canvas = useThree((state) => state.gl.domElement);
  useDesktopCommentPlacement(activeTool === "comment", selectDesktopComment);
  const { onSurfacePointerDown, onSurfacePointerUp } = useSurfaceEvents();
  useLayoutEffect(() => {
    graphics.canvas = canvas;
    const hit = {
      position: [1, 0, 0] as [number, number, number],
      normal: [0, 1, 0] as [number, number, number],
      sceneObjectId: shape.id,
    };
    const down = (nativeEvent: PointerEvent) =>
      onSurfacePointerDown?.(hit, {
        nativeEvent,
      } as Parameters<NonNullable<typeof onSurfacePointerDown>>[1]);
    const up = (nativeEvent: PointerEvent) =>
      onSurfacePointerUp?.(hit, {
        nativeEvent,
      } as Parameters<NonNullable<typeof onSurfacePointerUp>>[1]);
    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointerup", up);
    return () => {
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointerup", up);
    };
  }, [canvas, onSurfacePointerDown, onSurfacePointerUp]);
  return null;
}

const localMeshBounds: SceneSurfaceBounds = {
  center: [0, 0, 0],
  min: [-1, -1, -1],
  max: [1, 1, 1],
  radius: 1,
};
const identity = new Matrix4();

// Match SceneModels → SceneClouds: derive matrices from the render-list
// identity, then let the actual committed mesh reporter feed SceneContents.
// This represents an already-loaded GLB, without a loader, RAF, or cleanup.
function MeshBoundsProbe() {
  const {
    renderObjects,
    reviewAfter,
    meshBoundsBeforeFrame,
    reportPresentationBounds,
    renderedSurfaceBounds,
  } = useSceneServices();
  const model = useMemo(
    () => resolveSceneObjectTransforms(renderObjects ?? []).get(shape.id),
    [renderObjects],
  );
  useReportMeshBounds(reviewAfter && model ? localMeshBounds : null, {
    id: shape.id,
    worldMatrix: model?.matrix ?? identity,
    effectiveVisible: model?.visible ?? false,
    boundsSource: reviewAfter,
    meshBoundsBeforeFrame,
    onReady: ({ bounds }) => {
      if (reviewAfter)
        reportPresentationBounds?.(reviewAfter, shape.id, bounds);
    },
  });
  return (
    <output aria-label="Mesh bounds">
      {renderedSurfaceBounds?.[shape.id]?.center[0]}
    </output>
  );
}

function ReplyProbe() {
  const actions = useEditorActions();
  const mutation = useSubmitCommentThreadMessage(actions);
  return (
    <button
      onClick={() =>
        void mutation
          .submit({
            kind: "append",
            pinId: "pin",
            body: {
              text: "Exact pending reply",
              client_message_id: "fa70a33b-8b5a-42e5-bc95-84b1427fb626",
            },
          })
          .catch(() => undefined)
      }
    >
      Reply
    </button>
  );
}

afterEach(() => {
  cleanup();
  captureInputs.mockClear();
  graphics.frames.mockClear();
  graphics.draw.mockClear();
  graphics.ready = true;
  graphics.mountCapture = false;
  graphics.mobile = false;
  graphics.cameraX = 0;
  graphics.capture = undefined;
  graphics.canvas = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  forgetProjectRevision(id);
});

it.each([
  ["default", "revision", undefined],
  ["custom", "revision", { background: { light: "#d8c8b7" } }],
  ["custom", "file", { vignette: { enabled: true } }],
  ["custom", "session", { background: { dark: "#39302b" } }],
  ["custom", "held-session", { background: { dark: "#39302b" } }],
  ["custom", "held-clock", { background: { dark: "#39302b" } }],
  ["custom", "held-route", { background: { dark: "#39302b" } }],
  ["custom", "held-restamp", { background: { dark: "#39302b" } }],
  ["mesh bounds", "held-restamp", undefined],
  ["mesh bounds", "held-visibility", undefined],
  ["mesh bounds", "playing-visibility", undefined],
  ["default", "wheel-camera-split", undefined],
  ["default", "saved-camera-replacement", undefined],
  ["mesh bounds", "desktop-old-mode", undefined],
  ["mesh bounds", "desktop-mode-round-trip", undefined],
  ["mesh bounds", "desktop-split-before-down", undefined],
  ["mesh bounds", "desktop-split-before-up", undefined],
  ["mesh bounds", "desktop-route-round-trip", undefined],
  ["mesh bounds", "desktop-changed-draw-round-trip", undefined],
  ["mesh bounds", "desktop-direct-action", undefined],
  ["custom", "held-camera-missing", { background: { dark: "#39302b" } }],
  ["custom", "held-camera-foreign", { background: { dark: "#39302b" } }],
  ["custom", "held-camera-old", { background: { dark: "#39302b" } }],
  ["custom", "held-camera-change", { background: { dark: "#39302b" } }],
  ["custom", "held-matrix-loading", { background: { dark: "#39302b" } }],
  ["custom", "held-matrix-empty", { background: { dark: "#39302b" } }],
  ["custom", "held-matrix-before-change", { background: { dark: "#39302b" } }],
  ["custom", "held-matrix-before-same", { background: { dark: "#39302b" } }],
  ["custom", "held-matrix-camera-first", { background: { dark: "#39302b" } }],
  ["custom", "held-matrix-superseded", { background: { dark: "#39302b" } }],
  ["custom", "held-matrix-superseded-before-deadline-fresh", undefined],
  ["custom", "held-matrix-superseded-before-deadline-hung", undefined],
  ["custom", "held-matrix-superseded-after-deadline-fresh", undefined],
  ["custom", "held-matrix-superseded-after-deadline-hung", undefined],
  [
    "custom",
    "held-matrix-superseded-change",
    { background: { dark: "#39302b" } },
  ],
  ["custom", "held-file", { background: { dark: "#39302b" } }],
  ["custom", "project", { background: { light: "#d8c8b7" } }],
] as const)(
  "renews the %s scene lease without republishing, then fences a changed %s owner",
  async (mode, ending, appearance) => {
    const store = createEditorStore();
    const actions = createEditorActions(store);
    const settings = createUserSettingsStore();
    const desktopContact = ending.startsWith("desktop-");
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: Infinity,
          ...(desktopContact && { structuralSharing: false }),
        },
      },
    });
    const withBounds = mode === "mesh bounds";
    const playing = ending === "playing-visibility";
    const withVisibility =
      playing || ending === "held-visibility" || desktopContact;
    graphics.mountCapture = withVisibility;
    graphics.mobile = playing;
    const renderVisibility = () =>
      act(() => graphics.frames.mock.lastCall![0]());
    const restamped = ending === "held-restamp" || withVisibility;
    const features = [
      {
        project: {
          scene: withBounds
            ? [
                RenderProbe,
                ReplyProbe,
                MeshBoundsProbe,
                ...(withVisibility ? [CaptureProbe, PlaybackControls] : []),
                ...(desktopContact ? [DesktopContactProbe] : []),
              ]
            : [RenderProbe, ReplyProbe],
        },
      },
    ];
    const post = Promise.withResolvers<Response>();
    const refreshedDiscovery = Promise.withResolvers<Response>();
    const replacementDiscovery = Promise.withResolvers<Response>();
    const superseded = ending.startsWith("held-matrix-superseded");
    const deadlineCase = ending.includes("deadline");
    const afterDeadline = ending.includes("after-deadline");
    const replacementChanged = ending === "held-matrix-superseded-change";
    const producers: (AbortSignal | null | undefined)[] = [];
    let posted = false;
    let holdDiscovery = false;
    let blockLaterDiscovery = false;
    let discoveryReads = 0;
    const lateCamera = ending.startsWith("held-camera-");
    const matrix = ending.startsWith("held-matrix-");
    const provide = vi.spyOn(actions, "providePendingScenePreview");
    // Sample the renderer's query-driven update before the review actions have
    // sampled that same read via their imperative canonical check or discovery.
    let holdReviewSync = false;
    const connect = actions.connectSceneReview;
    vi.spyOn(actions, "connectSceneReview").mockImplementation((...args) => {
      const lease = connect(...args);
      return {
        ...lease,
        checkCanonical: () => {
          if (!holdReviewSync) lease.checkCanonical();
        },
      };
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) => {
        if (
          path === `/api/v1/projects/${id}/comment-pins/pin/thread` &&
          init?.method === "POST"
        ) {
          expect(new Headers(init.headers).get("If-Match")).toBe('"7"');
          posted = true;
          holdDiscovery = true;
          return post.promise;
        }
        if (
          !holdReviewSync &&
          path === `/api/v1/projects/${id}/comment-scene-diffs`
        ) {
          discoveryReads++;
          producers.push(init?.signal);
          if (blockLaterDiscovery && superseded)
            return replacementDiscovery.promise.then((response) =>
              response.clone(),
            );
          if (blockLaterDiscovery) return new Promise(() => {});
          return holdDiscovery
            ? refreshedDiscovery.promise.then((response) => response.clone())
            : Promise.resolve(Response.json(discovery));
        }
        return new Promise(() => {});
      }),
    );
    function putScene(object: SceneObject, revision = 7) {
      client.setQueryData<listSceneObjectsResponseSuccess>(
        getListSceneObjectsQueryKey(object.project_id),
        {
          status: 200,
          headers: new Headers({ ETag: `"${revision}"` }),
          data: [object, { ...light, project_id: object.project_id }],
        },
      );
    }
    function putProject(
      project: string,
      value: ViewportAppearance | undefined,
      revision = 7,
    ) {
      client.setQueryData<getProjectResponseSuccess>(
        getGetProjectQueryKey(project),
        {
          status: 200,
          headers: new Headers({ ETag: `"${revision}"` }),
          data: {
            id: project,
            revision,
            name: "Project",
            anchor_count: 0,
            segment_count: 0,
            viewport_appearance: value,
          },
        },
      );
    }
    function putRoute(revision: number, clock = 14, z = 2, projectId = id) {
      const trajectory: getCompiledTrajectoryResponseSuccess["data"] = {
        project_id: projectId,
        revision,
        duration_seconds: clock ? 4 : 0,
        timeline: clock
          ? {
              duration_seconds: clock,
              ...(withVisibility && {
                visibility_tracks: [
                  {
                    property: "visible",
                    target: { kind: "placement", id: shape.id },
                    keys: [{ id: "hide", time_seconds: 2, value: false }],
                  },
                ],
              }),
            }
          : undefined,
        total_length: clock ? 3 : 0,
        warnings: [],
        arc_length_table: [],
        position_segments: clock
          ? [
              {
                source_segment_id: "segment",
                p0: [0, 0, z],
                p1: [1, 0, z],
                p2: [2, 0, z],
                p3: [3, 0, z],
                length: 3,
              },
            ]
          : [],
        camera_track: {
          default_aim: { kind: "follow_path" },
          default_orientation: {},
          world_up: [0, 1, 0],
          keyframes: [],
          orientation_keyframes: [],
          depth_of_field_keyframes: [],
        },
        motion_profile: { default_speed: 1, keyframes: [] },
      };
      client.setQueryData<getCompiledTrajectoryResponseSuccess>(
        getGetCompiledTrajectoryQueryKey(id),
        {
          status: 200,
          headers: new Headers({ ETag: `"${revision}"` }),
          data: trajectory,
        },
      );
      return trajectory;
    }
    function tree(project: string) {
      return (
        <QueryClientProvider client={client}>
          <AuthProvider>
            <ResourceScopeProvider projectId={project}>
              <EditorStoreProvider store={store}>
                <UserSettingsStoreProvider store={settings}>
                  <EditorActionsProvider actions={actions}>
                    <SlotProvider features={features}>
                      <ViewportProvider>
                        <SceneContents background={[0, 0, 0, 1]} dark={false} />
                      </ViewportProvider>
                    </SlotProvider>
                  </EditorActionsProvider>
                </UserSettingsStoreProvider>
              </EditorStoreProvider>
            </ResourceScopeProvider>
          </AuthProvider>
        </QueryClientProvider>
      );
    }
    client.setQueryData(editorSessionQueryKey, session);
    rememberProjectRevision(id, 7);
    client.setQueryData(getListCommentPinsQueryKey(id), {
      status: 200,
      data: [{ id: "pin" }],
      headers: new Headers({ ETag: '"7"' }),
    });
    putProject(id, appearance);
    putScene(shape);
    const route =
      (playing ||
        desktopContact ||
        ending === "wheel-camera-split" ||
        ending === "saved-camera-replacement" ||
        ending.startsWith("held-")) &&
      ending !== "held-matrix-loading"
        ? putRoute(7, ending === "held-matrix-empty" ? 0 : 14)
        : null;
    const mounted = render(tree(id));
    try {
      const output = screen.getByRole("status", { name: "" });
      await waitFor(() => expect(output.dataset.preview).toBe("#ff0000"));
      if (withBounds)
        expect(screen.getByLabelText("Mesh bounds").textContent).toBe("1");
      const source = output.dataset.source;
      const sourceKey = output.dataset.sourceKey;
      expect(source).toBeDefined();
      expect(output.textContent).toBe("/lease-old");
      const preview = store.getState().pendingScenePreview!.presentation;
      const editor = actions.getSceneReviewEditor(id)!;
      const fresh = { ...shape, download_url: "/lease-fresh" };
      holdReviewSync = true;
      act(() => putScene(fresh));
      expect(
        actions.readPendingSceneRenderObjects(preview)[0]?.download_url,
      ).toBe("/lease-old");
      await waitFor(() => expect(output.textContent).toBe("/lease-fresh"));
      expect(screen.getByRole("status", { name: "" })).toBe(output);
      expect(store.getState().pendingScenePreview?.presentation).toBe(preview);
      expect(preview.objects[0]?.download_url).toBe("/lease-old");
      expect(output.dataset.file).toBe("file");

      if (ending === "saved-camera-replacement") {
        const readCamera = () => captureInputs.mock.lastCall?.[0];
        act(() => store.setState({ pendingScenePreview: null }));
        await waitFor(() => expect(readCamera()?.after).toBeUndefined());
        const old = readCamera()!;
        expect(old.trajectory?.revision).toBe(7);
        expect(old.isCameraSourceCurrent?.()).toBe(true);
        act(() => {
          putRoute(7, 14, 8);
          expect(readCamera()).toBe(old);
          expect(old.isCameraSourceCurrent?.()).toBe(false);
        });
        await waitFor(() =>
          expect(readCamera()?.trajectory?.position_segments[0]?.p0[2]).toBe(8),
        );
        expect(readCamera()?.isCameraSourceCurrent?.()).toBe(true);
        return;
      }

      if (ending === "wheel-camera-split") {
        const readCamera = () => captureInputs.mock.lastCall?.[0];
        await waitFor(() => expect(readCamera()?.trajectory?.revision).toBe(7));
        const old = readCamera()!;
        const pending = store.getState().pendingScenePreview!;
        expect(old.isCameraSourceCurrent?.()).toBe(true);
        act(() => {
          putScene(fresh, 8);
          putProject(id, appearance, 8);
          // The geometry After belongs to the new revision, but the old
          // successful camera query and last presented frame remain.
          store.setState({ pendingScenePreview: { ...pending, etag: '"8"' } });
          expect(old.isCameraSourceCurrent?.()).toBe(false);
        });
        expect(output.dataset.preview).toBe("#ff0000");
        await waitFor(() => expect(readCamera()?.trajectory).toBeNull());
        act(() => putRoute(8, 22));
        await waitFor(() => expect(readCamera()?.trajectory?.revision).toBe(8));
        expect(readCamera()?.isCameraSourceCurrent?.()).toBe(true);
        expect(old.isCameraSourceCurrent?.()).toBe(false);
        return;
      }

      if (desktopContact) {
        const key = getGetCompiledTrajectoryQueryKey(id);
        const original =
          client.getQueryData<getCompiledTrajectoryResponseSuccess>(key)!;
        expect(original.data).toBe(route);
        const canvas = graphics.canvas!;
        document.body.appendChild(canvas);
        const frameCapture = graphics.capture!;
        const arm = () =>
          actions.setActiveTool("comment", {
            commentPlacementModifier: "Control",
          });
        const cameraView = () => {
          actions.setCameraMode("trajectory");
          arm();
        };
        const pointer = (type: "pointerdown" | "pointerup") =>
          canvas.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              button: 0,
              buttons: type === "pointerdown" ? 1 : 0,
              isPrimary: true,
              pointerType: "mouse",
              pointerId: 1,
              ctrlKey: true,
              metaKey: true,
              clientX: 50,
              clientY: 50,
            }),
          );
        const tap = () => {
          pointer("pointerdown");
          pointer("pointerup");
        };
        const draft = () => store.getState().desktopCommentDraft;
        const split = () => putRoute(8, 14);
        try {
          act(() => {
            arm();
            actions.setPlaybackFrame({ elapsed: 1, pathPosition: 0 });
            if (ending !== "desktop-old-mode") cameraView();
          });
          renderVisibility();
          expect(graphics.draw).toHaveBeenCalled();
          expect(frameCapture.readFrame()?.elapsedSeconds).toBe(1);
          if (ending === "desktop-old-mode") {
            act(() => {
              cameraView();
              tap();
            });
          } else if (ending === "desktop-direct-action") {
            act(() =>
              actions.selectDesktopComment({
                kind: "surface",
                placementFrame: frameCapture.createCommentPlacementFrame(),
                hit: {
                  sceneObjectId: shape.id,
                  position: [1, 0, 0],
                  normal: null,
                },
              }),
            );
          } else if (ending === "desktop-split-before-down") {
            act(() => {
              split();
              tap();
            });
          } else if (ending === "desktop-route-round-trip") {
            act(() => {
              pointer("pointerdown");
              putRoute(7, 14, 3);
              client.setQueryData(key, original);
              expect(client.getQueryData(key)).toBe(original);
              pointer("pointerup");
              expect.soft(draft()).toBeNull();
              tap();
            });
          } else {
            act(() => pointer("pointerdown"));
            if (ending === "desktop-changed-draw-round-trip") {
              graphics.cameraX = 1;
              renderVisibility();
              graphics.cameraX = 0;
              renderVisibility();
            }
            act(() => {
              if (ending === "desktop-mode-round-trip") {
                actions.setCameraMode("orbit");
                cameraView();
              }
              if (ending === "desktop-split-before-up") split();
              pointer("pointerup");
              if (ending === "desktop-mode-round-trip") {
                expect.soft(draft()).toBeNull();
                tap();
              }
            });
          }
          expect.soft(draft()).toBeNull();
          act(() => {
            if (draft()) actions.closeDesktopComment(draft()!);
            if (
              ending === "desktop-split-before-down" ||
              ending === "desktop-split-before-up"
            ) {
              putScene(fresh, 8);
              putProject(id, appearance, 8);
            }
          });
          await waitFor(() =>
            expect(captureInputs.mock.lastCall?.[0]?.trajectory?.revision).toBe(
              ending.startsWith("desktop-split") ? 8 : 7,
            ),
          );
          renderVisibility();
          const first = frameCapture.readFrame()!;
          expect(structuredClone(first)).toEqual(first); // window.editor metadata stays wire-safe
          act(() => pointer("pointerdown"));
          renderVisibility();
          expect(frameCapture.readFrame()!.sequence).toBeGreaterThan(
            first.sequence,
          );
          expect(frameCapture.readFrame()!.sceneView).toEqual(first.sceneView);
          act(() => pointer("pointerup"));
          expect(draft()).toMatchObject({
            kind: "surface",
            hit: { sceneObjectId: shape.id },
          });
        } finally {
          canvas.remove();
        }
        return;
      }

      holdReviewSync = false;
      if (playing) {
        // A newer Play tick can change the live camera/clock without making
        // it onto the canvas. A hold owns the last submitted one.
        graphics.cameraX = 2;
        act(() => {
          actions.setCameraMode("trajectory");
          actions.setPlaybackFrame({ elapsed: 1, pathPosition: 0 });
          actions.setPlaying(true);
        });
        renderVisibility();
        const pick = graphics.pick()!;
        expect(pick.camera.matrixWorldInverse.elements[12]).toBe(-2);
        graphics.ready = false;
        graphics.cameraX = 9;
        act(() =>
          actions.advancePlayback(2, 14, (elapsed) => ({
            elapsed,
            pathPosition: 0,
          })),
        );
        renderVisibility();
        expect(graphics.pick()).toBe(pick);
        expect(pick.isCurrent()).toBe(true);
        expect(graphics.capture?.createCommentPlacementFrame()).toMatchObject({
          elapsedSeconds: 1,
          sceneView: { view_matrix: pick.camera.matrixWorldInverse.toArray() },
        });
        expect(store.getState().playback.elapsed).toBe(3);
        return;
      }
      if (ending.startsWith("held-")) {
        const preHoldEpoch = store.getState().commentSurfaceEpoch;
        const selected = { kind: "comment", id: "pin" } as const;
        if (superseded) act(() => actions.selectMobilePoint(selected));
        const capture = captureInputs.mock.lastCall?.[0];
        const drawnSource = capture?.timeline?.source;
        const initialPick = capture?.timeline?.capturePickAuthority?.();
        if (withVisibility) {
          expect(drawnSource?.revision).toBe(7);
          expect(capture?.timeline?.canSubmit()).toBe(true);
          expect(initialPick?.()).toBe(true);
          renderVisibility();
          expect(graphics.draw).toHaveBeenLastCalledWith(true);
          act(() => actions.setPlaybackFrame({ elapsed: 3, pathPosition: 0 }));
          renderVisibility();
          expect(graphics.draw).toHaveBeenLastCalledWith(false);
          expect(capture?.timeline?.owner.readPresented()?.elapsedSeconds).toBe(
            3,
          );
          // A genuine seek prepares Show, but Spark is not ready to draw it.
          graphics.ready = false;
          graphics.draw.mockClear();
          act(() => actions.setPlaybackFrame({ elapsed: 1, pathPosition: 0 }));
          renderVisibility();
          expect(graphics.draw).not.toHaveBeenCalled();
          expect(capture?.timeline?.owner.readPresented()?.elapsedSeconds).toBe(
            3,
          );
          graphics.ready = true;
        } else {
          act(() =>
            actions.recordSceneReviewFrame(preview, true, route, () => true),
          );
        }
        const initialHit = actions.readCommentPreviewHit(preview, shape.id);
        if (superseded) {
          expect(initialHit).toBeDefined();
          expect(
            actions.getPendingReviewedPair(preview, selected),
          ).not.toBeNull();
        }
        const schedule = globalThis.setTimeout;
        let expireHold: (() => void) | undefined;
        if (deadlineCase) {
          vi.spyOn(globalThis, "setTimeout").mockImplementation(
            (callback, delay, ...args) => {
              if (delay === 15_000) {
                expect(expireHold).toBeUndefined();
                expireHold = () => callback(...args);
                return schedule(() => {}, delay);
              }
              return schedule(callback, delay, ...args);
            },
          );
        }
        act(() => screen.getByRole("button", { name: "Reply" }).click());
        await waitFor(() => expect(posted).toBe(true));
        act(() => putScene(fresh, 8)); // only the scene list has caught up
        expect(store.getState().pendingScenePreview).toBeNull();
        expect(store.getState().heldCommentAfter).toBe(preview);
        expect(store.getState().commentSurfaceEpoch).toBe(preHoldEpoch + 1);
        expect(output.dataset.preview).toBe("#ff0000");
        expect(output.textContent).toBe("/lease-fresh");
        expect(output.dataset.source).toBe(source);
        expect(output.dataset.sourceKey).toBe(sourceKey);
        expect(screen.getByRole("status", { name: "" })).toBe(output);
        if (withBounds) {
          expect(screen.getByLabelText("Mesh bounds").textContent).toBe("1");
          expect(output.dataset.readOnly).toBe("true");
          expect(
            actions.readCommentPreviewHit(preview, shape.id),
          ).toBeUndefined();
          expect(actions.captureCommentSurface()()).toBe(false);
          expect(actions.getPendingReviewedPair(preview, selected)).toBeNull();
        }
        if (withVisibility) {
          const held = captureInputs.mock.lastCall?.[0];
          expect(held?.readOnlyReview).toBe(true);
          expect(held?.timeline?.source).toBe(drawnSource);
          expect(held?.timeline?.canSubmit()).toBe(true);
          expect(initialPick?.()).toBe(false);
          expect(held?.timeline?.capturePickAuthority?.()()).toBe(false);
          expect(held?.canCopyAdmittedComparison?.(preview)).toBe(false);
          // The clock moved after the last admitted draw, before this hold.
          expect(store.getState().playback.elapsed).toBe(1);
          renderVisibility();
          expect.soft(graphics.draw).toHaveBeenNthCalledWith(1, false);
          fireEvent.change(
            screen.getByRole("slider", { name: "Playback position" }),
            { target: { value: "0" } },
          );
          expect(store.getState().playback).toMatchObject({
            elapsed: 0,
            playing: false,
          });
          expect(store.getState().heldCommentAfter).toBe(preview);
          renderVisibility();
          expect.soft(graphics.draw).toHaveBeenNthCalledWith(2, false);
          expect(graphics.pick()?.isCurrent()).toBe(false);
          act(() => held?.onReducedFrame?.(preview));
          expect(store.getState().heldCommentAfter).toBe(preview);
        }
        if (restamped) {
          act(() => putScene({ ...fresh, download_url: "/lease-fresher" }, 8));
          await waitFor(() =>
            expect(output.textContent).toBe("/lease-fresher"),
          );
          expect(store.getState().heldCommentAfter).toBe(preview);
          expect(output.dataset.source).toBe(source);
          expect(output.dataset.sourceKey).toBe(sourceKey);
          act(() => putScene(fresh, 8));
        }
        if (ending === "held-session") {
          act(() => client.setQueryData(editorSessionQueryKey, null));
        } else if (ending === "held-file") {
          act(() =>
            putScene(
              {
                ...fresh,
                library_asset_file_id: "replacement",
                download_url: "/lease-replacement",
              },
              8,
            ),
          );
          expect(store.getState().heldCommentAfter).toBeNull();
          expect(
            actions.readPendingSceneRenderObjects(preview)[0]?.download_url,
          ).toBe("/lease-old");
        } else if (matrix) {
          act(() => putProject(id, appearance, 8));
          expect(store.getState().heldCommentAfter).toBe(preview);
        } else if (lateCamera) {
          act(() => {
            if (ending === "held-camera-missing")
              client.removeQueries({
                queryKey: getGetCompiledTrajectoryQueryKey(id),
              });
            if (ending === "held-camera-foreign") putRoute(8, 92, 40, otherId);
            if (ending === "held-camera-old") putRoute(7, 92, 40);
            putProject(id, appearance, 8);
          });
          expect(store.getState().heldCommentAfter).toBe(preview);
        } else {
          act(() =>
            putRoute(
              8,
              ending === "held-clock" ? 22 : 14,
              ending === "held-route" ? 5 : 2,
            ),
          );
          // A compiled read on its own cannot drive the held graph.
          expect(store.getState().heldCommentAfter).toBe(preview);
          await waitFor(() => expect(output.dataset.clock).toBe("14"), {
            timeout: 500,
          });
          expect(output.dataset.route).toBe("2");
          act(() => putProject(id, appearance, 8));
          expect(store.getState().heldCommentAfter).toBe(preview);
          expect(store.getState().heldCommentAfterCameraOnly).toBe(!restamped);
          await waitFor(() =>
            expect(output.dataset.clock).toBe(
              ending === "held-clock" ? "22" : "14",
            ),
          );
          expect(output.dataset.route).toBe(
            ending === "held-route" ? "5" : "2",
          );
        }
        if (matrix) {
          const loading = ending === "held-matrix-loading";
          const empty = ending === "held-matrix-empty";
          const cameraFirst = ending === "held-matrix-camera-first";
          const changed = cameraFirst || ending === "held-matrix-before-change";
          const nextClock = changed ? 22 : empty || loading ? 0 : 14;
          function successorCamera() {
            putRoute(8, nextClock, changed ? 5 : 2);
          }
          async function acknowledgeReply() {
            await act(async () =>
              post.resolve(
                Response.json(
                  { pin: { id: "pin" }, message: { id: "reply" } },
                  { status: 201, headers: { ETag: '"8"' } },
                ),
              ),
            );
          }
          if (loading) {
            act(() => putRoute(8, 92, 40, otherId));
            await acknowledgeReply();
          }
          if (cameraFirst) act(successorCamera);
          if (ending === "held-matrix-before-change") {
            // Mark the pin query invalidated before A settles so the POST's
            // normal invalidation won't start B in this same-request control.
            await act(async () =>
              client.invalidateQueries({
                queryKey: getListCommentPinsQueryKey(id),
                exact: true,
                refetchType: "none",
              }),
            );
          }
          provide.mockClear();
          await act(async () =>
            refreshedDiscovery.resolve(
              Response.json({ ...discovery, scene_revision: 8 }),
            ),
          );
          await waitFor(() => expect(provide).toHaveBeenCalled());
          expect(store.getState().pendingScenePreview).toBeNull();
          expect(actions.captureCommentSurface()()).toBe(false);
          expect(output.dataset.readOnly).toBe("true");
          if (!cameraFirst) {
            expect(output.dataset.preview).toBe("#ff0000");
            expect(output.dataset.cameraRevision).toBe(
              loading ? undefined : "7",
            );
          }
          blockLaterDiscovery = true;
          if (superseded) {
            const reads = discoveryReads;
            const producerA = producers.at(-1);
            expect(producerA?.aborted).toBe(false);
            const frozenSurface = actions.captureCommentSurface();
            if (afterDeadline) {
              expect(expireHold).toBeTypeOf("function");
              act(expireHold!);
              // Only this still-current staged candidate can wait past the
              // deadline, and it has no authority before camera and receipt.
              expect(store.getState().heldCommentAfter).toBe(preview);
              expect(store.getState().pendingScenePreview).toBeNull();
            }
            const pinsKey = getListCommentPinsQueryKey(id);
            await act(async () =>
              client.invalidateQueries({ queryKey: pinsKey, exact: true }),
            );
            expect(discoveryReads).toBe(reads + 1);
            const producerB = producers.at(-1);
            expect(producerB).not.toBe(producerA);
            expect(producerB?.aborted).toBe(false);
            act(successorCamera);
            await acknowledgeReply();
            expect(getProjectRevision(id)).toBe(8);
            // B is already at the transport, but hasn't returned. A must
            // not regain authority just because both replies would use ETag 8.
            expect(store.getState().pendingScenePreview).toBeNull();
            expect(producerA?.aborted).toBe(true);
            expect(frozenSurface()).toBe(false);
            expect(
              actions.readCommentPreviewHit(preview, shape.id),
            ).toBeUndefined();
            expect(actions.isCommentPreviewHitCurrent(initialHit!)).toBe(false);
            if (!afterDeadline)
              expect(readOrdinaryCommentScope(store, selected)).toBeUndefined();
            expect(
              actions.getPendingReviewedPair(preview, selected),
            ).toBeNull();
            expect(actions.captureCommentAfterRefresh()).toBeUndefined();
            if (deadlineCase) {
              if (!afterDeadline) {
                expect(output.dataset.readOnly).toBe("true");
                expect(expireHold).toBeTypeOf("function");
                act(expireHold!);
              }
              expect(store.getState().heldCommentAfter).toBeNull();
              expect(store.getState().heldCommentAfterTrajectory).toBeNull();
              expect(store.getState().pendingScenePreview).toBeNull();
              expect(output.dataset.readOnly).toBe("false");
              expect(actions.captureCommentSurface()()).toBe(true);
              expect(producerB?.aborted).toBe(false);
              expect(store.getState().commentSurfaceEpoch).toBe(
                preHoldEpoch + 1,
              );
            } else expect(output.dataset.readOnly).toBe("true");
            expect(discoveryReads).toBe(reads + 1);
            if (ending.endsWith("hung")) return; // B never returns.
            await act(async () =>
              replacementDiscovery.resolve(
                Response.json({
                  ...discovery,
                  scene_revision: 8,
                  proposals: !replacementChanged
                    ? discovery.proposals
                    : discovery.proposals.map((proposal) => ({
                        ...proposal,
                        revision: 2,
                        operations: [
                          ...proposal.operations,
                          {
                            op: "set_viewport_background",
                            changes: { light: "#00ff00" },
                          },
                        ],
                      })),
                }),
              ),
            );
            await waitFor(() =>
              expect(store.getState().pendingScenePreview?.etag).toBe('"8"'),
            );
            expect(output.dataset.preview).toBe(
              replacementChanged ? "#00ff00" : "#ff0000",
            );
            expect(output.dataset.cameraRevision).toBe("8");
            expect(discoveryReads).toBe(reads + 2);
            expect(producers.at(-1)).toBe(producerB);
            const next = store.getState().pendingScenePreview!.presentation;
            expect(next).not.toBe(preview);
            expect(
              actions.getPendingReviewedPair(next, selected)?.revision,
            ).toBe(replacementChanged ? 2 : 1);
            return;
          }
          const reads = discoveryReads;
          if (!cameraFirst) act(successorCamera);
          if (!loading) {
            expect(store.getState().pendingScenePreview).toBeNull();
            expect(actions.captureCommentSurface()()).toBe(false);
            await waitFor(() =>
              expect(output.dataset.preview).toBe(
                changed ? undefined : "#ff0000",
              ),
            );
            expect(output.dataset.clock).toBe(
              nextClock ? String(nextClock) : undefined,
            );
            expect(discoveryReads).toBe(reads);
            if (ending === "held-matrix-before-change") {
              act(() => putRoute(8, 92, 40, otherId));
              expect(output.dataset.clock).toBe("22");
            }
            await acknowledgeReply();
            if (ending === "held-matrix-before-change") {
              expect(store.getState().pendingScenePreview).toBeNull();
              expect(actions.captureCommentSurface()()).toBe(false);
              act(successorCamera);
              expect(discoveryReads).toBe(reads);
            }
          }
          await waitFor(() =>
            expect(store.getState().pendingScenePreview?.etag).toBe('"8"'),
          );
          await waitFor(() => expect(output.dataset.preview).toBe("#ff0000"));
          expect(output.dataset.cameraRevision).toBe("8");
          expect(output.dataset.clock).toBe(
            nextClock ? String(nextClock) : undefined,
          );
        } else if (restamped || lateCamera) {
          await act(async () =>
            post.resolve(
              Response.json(
                { pin: { id: "pin" }, message: { id: "reply" } },
                { status: 201, headers: { ETag: '"8"' } },
              ),
            ),
          );
          expect(getProjectRevision(id)).toBe(8);
          expect(store.getState().heldCommentAfter).toBe(preview);
          provide.mockClear();
          await act(async () =>
            refreshedDiscovery.resolve(
              Response.json({ ...discovery, scene_revision: 8 }),
            ),
          );
          if (lateCamera) {
            await waitFor(() => expect(provide).toHaveBeenCalled());
            expect(store.getState().heldCommentAfter).toBe(preview);
            expect(store.getState().pendingScenePreview).toBeNull();
            expect(actions.captureCommentSurface()()).toBe(false);
            expect(output.dataset.readOnly).toBe("true");
            expect(output.dataset.clock).toBe("14");
            expect(output.dataset.route).toBe("2");
            expect(output.dataset.source).toBe(source);
            expect(output.dataset.sourceKey).toBe(sourceKey);
            const reads = discoveryReads;
            const changed = ending === "held-camera-change";
            act(() => putRoute(8, changed ? 22 : 14, changed ? 5 : 2));
            await waitFor(() =>
              expect(output.dataset.route).toBe(changed ? "5" : "2"),
            );
            expect(output.dataset.clock).toBe(changed ? "22" : "14");
            expect(discoveryReads).toBe(reads);
          }
          await waitFor(() =>
            expect(store.getState().pendingScenePreview?.etag).toBe('"8"'),
          );
          expect(output.dataset.preview).toBe("#ff0000");
          if (withVisibility) {
            const settled = captureInputs.mock.lastCall?.[0];
            expect(settled?.readOnlyReview).toBe(false);
            expect(settled?.timeline?.source?.revision).toBe(8);
            expect(settled?.timeline?.canSubmit()).toBe(true);
            expect(settled?.timeline?.capturePickAuthority?.()()).toBe(true);
            expect(initialPick?.()).toBe(false);
            renderVisibility();
            expect(graphics.draw).toHaveBeenNthCalledWith(3, true);
            expect(settled?.timeline?.owner.readPresented()).toMatchObject({
              revision: 8,
              elapsedSeconds: 0,
            });
            expect(graphics.pick()?.isCurrent()).toBe(true);
            act(() =>
              actions.setPlaybackFrame({ elapsed: 3, pathPosition: 0 }),
            );
            renderVisibility();
            expect(graphics.draw).toHaveBeenNthCalledWith(4, false);
          }
        } else {
          await act(async () =>
            post.resolve(
              Response.json(
                {
                  detail: "Scene revision conflict",
                  code: "revision_conflict",
                },
                { status: 409 },
              ),
            ),
          );
          expect(getProjectRevision(id)).toBe(7);
        }
        await waitFor(() =>
          expect(store.getState().heldCommentAfter).toBeNull(),
        );
        await waitFor(() =>
          expect(output.textContent).toBe(
            ending === "held-file" ? "/lease-replacement" : "/lease-fresh",
          ),
        );
        if (ending !== "held-session")
          expect(output.dataset.source).toBe(source);
        if (ending === "held-file")
          expect(output.dataset.sourceKey).not.toBe(sourceKey);
        else expect(output.dataset.sourceKey).toBe(sourceKey);
        expect(store.getState().commentSurfaceEpoch).toBe(preHoldEpoch + 1);
      }
      act(() => {
        if (ending === "revision")
          putScene({ ...fresh, download_url: "/other-revision" }, 8);
        if (ending === "file")
          putScene({
            ...fresh,
            library_asset_file_id: "replacement",
            download_url: "/other-file",
          });
        if (ending === "session")
          client.setQueryData(editorSessionQueryKey, null);
        if (ending === "project") {
          putProject(otherId, undefined);
          putScene({
            ...fresh,
            project_id: otherId,
            download_url: "/other-project",
          });
        }
      });
      if (ending === "project") mounted.rerender(tree(otherId));
      if (!restamped && !lateCamera && !matrix)
        await waitFor(() => expect(output.dataset.preview).toBeUndefined());
      if (
        ending === "session" ||
        ending === "held-session" ||
        ending === "project"
      )
        expect(editor.signal.aborted).toBe(true);
      if (ending === "revision" || ending === "file" || ending === "project")
        expect(output.textContent).toBe(`/other-${ending}`);
      if (ending === "file") expect(output.dataset.file).toBe("replacement");
      expect(actions.readPendingSceneRenderObjects(preview)).toBe(
        preview.objects,
      );
    } finally {
      mounted.unmount();
      client.clear();
    }
  },
);

it.each([true, false])(
  "guards canonical capture while a Fade-out source is pending (enabled=%s)",
  (enabled) => {
    const store = createEditorStore();
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("{}", { status: 404 }))),
    );
    client.setQueryData(editorSessionQueryKey, session);
    rememberProjectRevision(id, 8);
    client.setQueryData(getGetProjectQueryKey(id), {
      status: 200,
      headers: new Headers({ ETag: '"8"' }),
      data: { id, revision: 8, name: "Project" },
    });
    client.setQueryData(getGetCompiledTrajectoryQueryKey(id), {
      status: 200,
      headers: new Headers({ ETag: '"7"' }),
      data: {
        project_id: id,
        revision: 7,
        duration_seconds: 0,
        total_length: 0,
        warnings: [],
        arc_length_table: [],
        position_segments: [],
        camera_track: {
          default_aim: { kind: "follow_path" },
          default_orientation: {},
          world_up: [0, 1, 0],
          keyframes: [],
          orientation_keyframes: [],
          depth_of_field_keyframes: [],
        },
        motion_profile: { default_speed: 1, keyframes: [] },
        timeline: {
          duration_seconds: 10,
          fade_out_tracks: [
            {
              kind: "fade_out",
              enabled,
              target: { kind: "text_label", id: "label" },
              start_seconds: 2,
              duration_seconds: 2,
            },
          ],
        },
      },
    });
    render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <ResourceScopeProvider projectId={id}>
            <EditorStoreProvider store={store}>
              <UserSettingsStoreProvider store={createUserSettingsStore()}>
                <EditorActionsProvider actions={createEditorActions(store)}>
                  <SlotProvider features={[]}>
                    <ViewportProvider>
                      <SceneContents background={[0, 0, 0, 1]} dark={false} />
                    </ViewportProvider>
                  </SlotProvider>
                </EditorActionsProvider>
              </UserSettingsStoreProvider>
            </EditorStoreProvider>
          </ResourceScopeProvider>
        </AuthProvider>
      </QueryClientProvider>,
    );
    const capture = captureInputs.mock.lastCall?.[0];
    expect(capture?.timeline).toBeUndefined();
    expect(capture?.canonicalVisibilityMayAffectCapture).toBe(enabled);
  },
);
