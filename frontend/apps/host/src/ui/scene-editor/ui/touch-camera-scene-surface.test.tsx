// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { getGetCompiledTrajectoryQueryKey } from "@camera-path/api/client/generated/client";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import { CameraViewScene } from "@camera-path/feature-camera-view/scene/scene";
import {
  createEditorStore,
  EditorStoreProvider,
  ResourceScopeProvider,
} from "@camera-path/store";
import {
  createProjectTimeline,
  getProjectClock,
} from "@camera-path/trajectory-math";
import {
  useViewportServices,
  ViewportProvider,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { legacyFixture } from "@camera-path/trajectory-math/lib/project-timeline-legacy-fixture";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from "react";
import { PerspectiveCamera } from "three";
import { OrbitControls } from "three-stdlib";
import { afterEach, expect, it, vi } from "vitest";
import { TouchCameraSceneSurface } from "./touch-camera-scene-surface";

let trajectory: CompiledTrajectory;
let mobile: boolean;
let mountedOrbit: OrbitControls;
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => mobile,
}));
vi.mock("@camera-path/scene-runtime/viewport/scene-services-provider", () => ({
  useSceneServices: () => orbitServices,
}));
const orbitServices = { orbitTarget: [0, 0, 0], setOrbitTarget: () => {} };
vi.mock("@camera-path/feature-camera-view/scene/camera-view-offset", () => ({
  CameraViewOffset: () => null,
}));
vi.mock("@camera-path/feature-camera-view/scene/playback-camera", () => ({
  PlaybackCamera: () => null,
}));
vi.mock(
  "@camera-path/feature-camera-view/scene/trajectory-camera-control",
  () => ({
    TrajectoryCameraControl: () => null,
  }),
);
vi.mock(
  "@camera-path/feature-camera-view/scene/use-desktop-camera-look",
  () => ({
    useDesktopCameraLook: () => undefined,
  }),
);
const seamCamera = new PerspectiveCamera();
vi.mock("@react-three/fiber", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@react-three/fiber")>()),
  useThree: (select: (state: { camera: PerspectiveCamera }) => unknown) =>
    select({ camera: seamCamera }),
}));
vi.mock("@react-three/drei", () => ({
  // No WebGL needed: use the same controls Drei connects to events.connected.
  OrbitControls: ({
    camera = seamCamera,
    ref,
  }: {
    camera?: PerspectiveCamera;
    ref: Ref<OrbitControls>;
  }) => {
    const marker = useRef<HTMLSpanElement>(null);
    const [orbit] = useState(() => {
      camera.position.z = 6;
      return new OrbitControls(camera);
    });
    useImperativeHandle(ref, () => orbit, [orbit]);
    useEffect(() => {
      mountedOrbit = orbit;
      orbit.connect(marker.current!.parentElement!);
      return () => orbit.dispose();
    }, [orbit]);
    return <span ref={marker} hidden />;
  },
}));
afterEach(cleanup);

function nativeTrajectory(kind: "route" | "world"): CompiledTrajectory {
  const { position_segments, arc_length_table, total_length } = legacyFixture;
  return {
    ...legacyFixture,
    project_id: "native-camera",
    revision: 52,
    total_length: 0,
    position_segments: [],
    arc_length_table: [],
    trajectory_objects: [
      {
        id: "curve",
        name: "Curve",
        segments: position_segments,
        position_segments,
        arc_length_table,
        total_length,
      },
    ],
    timeline: {
      duration_seconds: 44,
      camera_progress: null,
      camera_position: {
        kind: "camera_position",
        keys: [
          {
            id: "start",
            time_seconds: 0,
            value:
              kind === "route"
                ? { kind: "trajectory", trajectory_id: "curve", u: 1 }
                : { kind: "world", position: [18, 0, 0] },
          },
          {
            id: "turn",
            time_seconds: 18,
            interpolation_to_next: "hold",
            value:
              kind === "route"
                ? { kind: "trajectory", trajectory_id: "curve", u: 0 }
                : { kind: "world", position: [0, 0, 0] },
          },
          {
            id: "end",
            time_seconds: 44,
            value: { kind: "world", position: [18, 0, 0] },
          },
        ],
      },
      camera_fov: {
        kind: "camera_fov",
        keys: [
          { id: "wide", time_seconds: 0, fov_degrees: 60 },
          { id: "narrow", time_seconds: 18, fov_degrees: 42 },
        ],
      },
    },
  };
}

function mount({
  inverted = false,
  wheelInverted = false,
  held = false,
  desktop = false,
  source,
  recording,
  orbit = false,
  withOrbitControls = false,
}: {
  inverted?: boolean;
  wheelInverted?: boolean;
  held?: boolean;
  desktop?: boolean;
  source?: CompiledTrajectory;
  recording?: boolean;
  orbit?: boolean;
  withOrbitControls?: boolean;
} = {}) {
  mobile = !desktop;
  trajectory = source ?? {
    ...legacyFixture,
    timeline: {
      duration_seconds: 10,
      camera_progress: {
        kind: "camera_progress",
        keys: [
          {
            id: "first",
            time_seconds: 0,
            progress: 0.8,
            interpolation_to_next: held ? "hold" : "linear",
          },
          { id: "last", time_seconds: 10, progress: 0.2 },
        ],
      },
    },
  };
  const store = createEditorStore();
  const actions = createEditorActions(store);
  if (withOrbitControls) vi.spyOn(actions, "observeCameraMode");
  if (!orbit) actions.setCameraMode("trajectory");
  const query = new QueryClient({
    defaultOptions: { queries: { enabled: false, staleTime: Infinity } },
  });
  const updateTrajectory = (data: CompiledTrajectory) =>
    query.setQueryData(getGetCompiledTrajectoryQueryKey(data.project_id), {
      status: 200,
      headers: new Headers({ ETag: `"${data.revision}"` }),
      data,
    });
  updateTrajectory(trajectory);
  const session = (session_id: string) =>
    query.setQueryData(editorSessionQueryKey, {
      session_id,
      user_id: "viewer",
      username: "Viewer",
    });
  session("initial");
  let connectRenderer: (canvas: HTMLCanvasElement) => () => void;
  let presentCamera: (withheld?: boolean) => void;
  let disconnectRenderer = () => {};
  const controlsChange = vi.fn();
  const wheelAccepted = vi.fn();
  const markerActivated = vi.fn();
  function SceneCanvas() {
    const ref = useRef<HTMLCanvasElement>(null);
    useSceneEvent("controlsChange", controlsChange);
    useSceneEvent("cameraWheelTravelAccepted", wheelAccepted);
    const { frameCapture } = useViewportServices();
    useLayoutEffect(() => {
      presentCamera = (withheld = false) => {
        const pending = store.getState().pendingScenePreview;
        const source = query.getQueryData<{ data: CompiledTrajectory }>(
          getGetCompiledTrajectoryQueryKey(trajectory.project_id),
        )?.data;
        frameCapture.recordView(
          {
            version: 1,
            ndc_depth: "minus_one_to_one",
            css_height: 1,
            css_width: 1,
            raster_height: 1,
            raster_width: 1,
            projection_matrix: [],
            view_matrix: [],
          },
          0,
          !withheld && source
            ? {
                trajectory: source,
                isCurrent: () =>
                  store.getState().pendingScenePreview === pending,
              }
            : undefined,
        );
      };
      connectRenderer = (canvas) => {
        disconnectRenderer = frameCapture.connect(
          () => {},
          undefined,
          undefined,
          undefined,
          undefined,
          canvas,
          undefined,
          () => canvas.closest<HTMLElement>('[data-testid="renderer"]'),
        );
        presentCamera();
        return disconnectRenderer;
      };
      connectRenderer(ref.current!);
      return () => disconnectRenderer();
    }, [frameCapture]);
    return <canvas ref={ref} data-testid="canvas" />;
  }
  const view = () => (
    <QueryClientProvider client={query}>
      <AuthProvider>
        <ResourceScopeProvider projectId={trajectory.project_id}>
          <EditorStoreProvider store={store}>
            <EditorActionsProvider actions={actions}>
              <ViewportProvider>
                <TouchCameraSceneSurface
                  inverted={inverted}
                  wheelInverted={wheelInverted}
                  recording={recording}
                >
                  <div data-testid="renderer">
                    <div>
                      <SceneCanvas />
                    </div>
                    {withOrbitControls && <CameraViewScene />}
                    <div
                      data-scene-text-label="note"
                      style={{ overflowY: "auto" }}
                    >
                      <span data-testid="label-child">Scene text</span>
                    </div>
                    <span data-measurement-label>
                      <span data-testid="measurement-child">5 m</span>
                    </span>
                    <button
                      data-scene-marker
                      onClick={markerActivated}
                      type="button"
                    >
                      <svg>
                        <path data-testid="marker-child" />
                      </svg>
                    </button>
                    <div data-scene-text-label="long">
                      <div style={{ overflowY: "auto" }}>
                        <span data-testid="scroll-child">Long text</span>
                      </div>
                      <textarea data-testid="field" />
                      <span data-testid="locally-owned">Local wheel</span>
                    </div>
                    <div data-testid="overlay">Unrelated renderer overlay</div>
                  </div>
                  <div data-scene-marker data-testid="foreign-marker" />
                </TouchCameraSceneSurface>
              </ViewportProvider>
              <button data-testid="sibling">Timeline control</button>
            </EditorActionsProvider>
          </EditorStoreProvider>
        </ResourceScopeProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
  const { getByTestId, rerender, unmount } = render(view(), {
    reactStrictMode: withOrbitControls,
  });
  const canvas = getByTestId("canvas");
  const overlay = getByTestId("overlay");
  const sibling = getByTestId("sibling");
  const scroller = canvas.closest("[data-scene-input-surface]")!.parentElement!
    .parentElement as HTMLDivElement;
  const touch = (clientY: number) => ({ identifier: 1, clientX: 100, clientY });
  const scroll = (top: number) => {
    scroller.scrollTop = top;
    fireEvent.scroll(scroller);
  };
  const primary = { pointerType: "touch", pointerId: 1, isPrimary: true };
  const tap = (target: HTMLElement = canvas) => {
    fireEvent.pointerDown(target, primary);
    fireEvent.pointerUp(target, primary);
  };
  const pan = () => {
    fireEvent.pointerDown(canvas, primary);
    fireEvent.touchStart(canvas, { touches: [touch(100)] });
    fireEvent.touchMove(canvas, { touches: [touch(60)] });
    // A native vertical pan cancels pointer delivery, but touch events persist.
    fireEvent.pointerCancel(canvas, primary);
  };
  const release = () => fireEvent.touchEnd(canvas, { touches: [] });
  const loseRouteDriver = () => {
    trajectory = {
      ...trajectory,
      revision: trajectory.revision + 1,
      timeline: { ...trajectory.timeline!, camera_progress: null },
    };
    updateTrajectory(trajectory);
    rerender(view());
  };
  return {
    actions,
    store,
    canvas,
    overlay,
    getByTestId,
    scroller,
    scroll,
    pan,
    release,
    sibling,
    primary,
    tap,
    loseRouteDriver,
    controlsChange,
    wheelAccepted,
    markerActivated,
    unmount,
    updateTrajectory,
    session,
    disconnectRenderer: () => disconnectRenderer(),
    presentCamera: (withheld?: boolean) => presentCamera(withheld),
    connectRenderer: (element: HTMLCanvasElement) => connectRenderer(element),
    setWheelInverted(value: boolean) {
      wheelInverted = value;
      rerender(view());
    },
    replaceTrajectory(next: CompiledTrajectory) {
      trajectory = next;
      updateTrajectory(next);
      rerender(view());
    },
  };
}

function stationaryNativeTrajectory() {
  const source = nativeTrajectory("world");
  const timeline = source.timeline!;
  const first = timeline.camera_position!.keys[0];
  timeline.camera_position!.keys = [
    first,
    { ...first, id: "last", time_seconds: 44 },
  ];
  timeline.camera_orientation = {
    kind: "camera_orientation",
    keys: [
      {
        id: "first",
        time_seconds: 2,
        value: { kind: "quaternion", quaternion: [0, 0, 0, 1] },
      },
      {
        id: "last",
        time_seconds: 30,
        value: { kind: "quaternion", quaternion: [0, 0, 0, -1] },
      },
    ],
  };
  timeline.camera_fov!.keys[1].fov_degrees =
    timeline.camera_fov!.keys[0].fov_degrees;
  return source;
}

it.each([false, true])(
  "does not claim stationary native input (desktop=%s)",
  (desktop) => {
    const source = stationaryNativeTrajectory();
    const { canvas, pan, scroll, scroller, store, controlsChange } = mount({
      desktop,
      source,
    });
    expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(false);
    expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
    pan();
    scroll(72);
    expect(store.getState().playback.elapsed).toBe(0);
    expect(controlsChange).not.toHaveBeenCalled();
  },
);

it.each(["look-at ray", "world-to-route point"] as const)(
  "does not claim stationary native input for a %s",
  (kind) => {
    const source = stationaryNativeTrajectory();
    const timeline = source.timeline!;
    const position = timeline.camera_position!;
    if (kind === "look-at ray") {
      position.keys.forEach((key) => {
        key.value = { kind: "world", position: [0, 0, 0] };
      });
      timeline.camera_orientation!.keys[0].value = {
        kind: "look_at",
        target: [0, 0, -1],
      };
      timeline.camera_orientation!.keys[1].value = {
        kind: "look_at",
        target: [0, 0, -2],
      };
    } else {
      position.keys[0].value = { kind: "world", position: [8, 0, 0] };
      position.keys[1].value = {
        kind: "trajectory",
        trajectory_id: "curve",
        u: 1,
      };
      timeline.camera_orientation!.keys[1].value =
        timeline.camera_orientation!.keys[0].value;
    }
    const clock = createProjectTimeline(source);
    expect(clock.cameraAt(0)).toEqual(clock.cameraAt(20));
    expect(clock.cameraAt(0)).toEqual(clock.cameraAt(44));
    for (const desktop of [false, true]) {
      const { canvas, pan, scroll, scroller, store, unmount } = mount({
        desktop,
        source,
      });
      expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(false);
      expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
      pan();
      scroll(72);
      expect(store.getState().playback.elapsed).toBe(0);
      unmount();
    }
  },
);

const hybridCases: {
  variant: string;
  yaw: number;
  quarterYaw?: number;
  middleYaw?: number;
  endYaw?: number;
  interpolation?: "linear" | "smoothstep" | "hold";
  duration?: number;
  startAt?: number;
  nativeOverride?: boolean;
  disabled?: boolean;
}[] = [
  {
    variant: "rotating fallback",
    yaw: 90,
    quarterYaw: 22.5,
    middleYaw: 45,
    endYaw: 90,
  },
  {
    variant: "linear full turn",
    yaw: 360,
    quarterYaw: 90,
    middleYaw: 180,
    endYaw: 360,
  },
  {
    variant: "linear double turn",
    yaw: 720,
    quarterYaw: 180,
    middleYaw: 360,
    endYaw: 720,
  },
  {
    variant: "smoothstep double turn",
    yaw: 720,
    interpolation: "smoothstep",
    quarterYaw: 112.5,
    middleYaw: 360,
    endYaw: 720,
  },
  {
    variant: "clipped double turn",
    yaw: 720,
    duration: 22,
    quarterYaw: 90,
    middleYaw: 180,
    endYaw: 360,
  },
  {
    variant: "held differing jump",
    yaw: 90,
    interpolation: "hold",
    endYaw: 90,
  },
  { variant: "held full turn", yaw: 360, interpolation: "hold" },
  { variant: "fixed heading", yaw: 0 },
  { variant: "future full turn", yaw: 360, startAt: 33, duration: 22 },
  { variant: "native override", yaw: 720, nativeOverride: true },
  { variant: "disabled legacy pose", yaw: 720, disabled: true },
];

it.each(
  hybridCases.flatMap((variant) =>
    [false, true].map((desktop) => ({ ...variant, desktop })),
  ),
)(
  "uses the effective quaternion for hybrid fixed positions: $variant (desktop=$desktop)",
  ({
    yaw,
    quarterYaw = 0,
    middleYaw = 0,
    endYaw = 0,
    interpolation = "linear",
    duration = 44,
    startAt = 0,
    nativeOverride,
    disabled,
    desktop,
  }) => {
    const source = stationaryNativeTrajectory();
    const timeline = source.timeline!;
    source.total_length = 8;
    source.position_segments = [
      {
        source_segment_id: "straight",
        p0: [0, 0, 0],
        p1: [2, 0, 0],
        p2: [6, 0, 0],
        p3: [8, 0, 0],
        length: 8,
      },
    ];
    source.arc_length_table = [
      { segment_index: 0, t: 0, distance: 0 },
      { segment_index: 0, t: 1, distance: 8 },
    ];
    source.trajectory_objects = [
      {
        id: "curve",
        name: "Straight curve",
        total_length: source.total_length,
        segments: source.position_segments,
        position_segments: source.position_segments,
        arc_length_table: source.arc_length_table,
      },
    ];
    source.camera_track = {
      ...source.camera_track,
      keyframes: [],
      orientation_keyframes: [],
    };
    source.motion_profile = { default_speed: 1, keyframes: [] };
    timeline.duration_seconds = duration;
    timeline.camera_progress = disabled ? null : "legacy";
    timeline.camera_position!.keys[0].value = {
      kind: "world",
      position: [8, 0, 0],
    };
    timeline.camera_position!.keys[1].value = {
      kind: "trajectory",
      trajectory_id: "curve",
      u: 1,
    };
    timeline.orientation = {
      kind: "camera_orientation",
      keys: [
        {
          id: "heading-start",
          time_seconds: startAt,
          interpolation_to_next: interpolation,
          orientation: { yaw_deg: 0 },
        },
        {
          id: "heading-end",
          time_seconds: 44,
          orientation: { yaw_deg: yaw },
        },
      ],
    };
    if (!nativeOverride) delete timeline.camera_orientation;
    const playback = createProjectTimeline(source);
    const first = playback.poseAt(0)!;
    const moving = [quarterYaw, middleYaw, endYaw].some(
      (angle) => angle % 360 !== 0,
    );
    expect(first.position.toArray()).toEqual([8, 0, 0]);
    for (const [seconds, expectedYaw] of [
      [duration / 4, quarterYaw],
      [duration / 2, middleYaw],
      [duration, endYaw],
    ]) {
      const pose = playback.poseAt(seconds)!;
      expect(pose.position).toEqual(first.position);
      expect(Math.abs(first.quaternion.dot(pose.quaternion))).toBeCloseTo(
        Math.abs(Math.cos((expectedYaw * Math.PI) / 360)),
      );
      if (nativeOverride) expect(Math.abs(pose.quaternion.w)).toBeCloseTo(1);
    }
    const { canvas, pan, scroll, scroller, store } = mount({ desktop, source });
    expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(
      moving && !desktop,
    );
    expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(!(moving && desktop));
    if (!desktop) {
      pan();
      scroll(72);
    }
    const { elapsed, touchRoute } = store.getState().playback;
    expect(elapsed).toBe(moving ? 1 : 0);
    expect(touchRoute).toBeUndefined();
  },
);

it("keeps a stale compiled camera from owning wheel on a split-revision geometry After", () => {
  const source = nativeTrajectory("world");
  const { canvas, store, controlsChange, presentCamera, replaceTrajectory } =
    mount({ desktop: true, source });
  act(() =>
    store.setState({
      pendingScenePreview: {
        etag: '"53"',
        presentation: { objects: [], appearance: {} },
        status: new Map(),
        before: null,
        rendered: false,
      },
    }),
  );
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
  expect(store.getState().playback.elapsed).toBe(0);
  expect(controlsChange).not.toHaveBeenCalled();
  presentCamera(true);
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
  replaceTrajectory({ ...source, revision: 53 });
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
  presentCamera();
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(false);
  expect(store.getState().playback.elapsed).toBe(1);
  expect(controlsChange).toHaveBeenCalledOnce();
});

it.each(["route", "rotation", "look-at", "fov"] as const)(
  "keeps motion in the %s channel when other channels are stationary",
  (channel) => {
    const source = stationaryNativeTrajectory();
    const { camera_position, camera_orientation, camera_fov } =
      source.timeline!;
    if (channel === "route") {
      const curve = nativeTrajectory("route").trajectory_objects![0];
      const segment = curve.position_segments[0];
      curve.position_segments = [{ ...segment, p3: segment.p0 }];
      source.trajectory_objects = [curve];
      camera_position!.keys[0].value = {
        kind: "trajectory",
        trajectory_id: curve.id,
        u: 0,
      };
      camera_position!.keys[1].value = {
        kind: "trajectory",
        trajectory_id: curve.id,
        u: 1,
      };
    }
    if (channel === "rotation")
      camera_orientation!.keys[1].value = {
        kind: "quaternion",
        quaternion: [0, 1, 0, 0],
      };
    if (channel === "look-at") {
      camera_orientation!.keys[0].value = {
        kind: "look_at",
        target: [18, 0, -1],
      };
      camera_orientation!.keys[1].value = {
        kind: "look_at",
        target: [19, 0, -2],
      };
    }
    if (channel === "fov") camera_fov!.keys[1].fov_degrees = 42;
    const timeline = createProjectTimeline(source);
    const { canvas, store, actions } = mount({ desktop: true, source });
    act(() => actions.setPlaybackFrame(timeline.frameAt(9)));
    if (channel === "route")
      expect(timeline.poseAt(0)?.position).toEqual(
        timeline.poseAt(44)?.position,
      );
    expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(false);
    expect(store.getState().playback.elapsed).toBe(10);
    expect(timeline.cameraAt(9)).not.toEqual(timeline.cameraAt(10));
  },
);

it("admits two wheels after live Camera View entry, but not after same-turn leave", () => {
  const { actions, canvas, store, controlsChange } = mount({
    desktop: true,
    source: nativeTrajectory("world"),
    orbit: true,
  });
  const orbitWheel = vi.fn();
  canvas.addEventListener("wheel", orbitWheel);
  act(() => {
    actions.setCameraMode("trajectory");
    expect(store.getState().camera.cameraMode).toBe("trajectory");
    expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(false);
    expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(false);
    expect(orbitWheel).not.toHaveBeenCalled();
    expect(store.getState().playback.elapsed).toBe(2);
    actions.setCameraMode("orbit");
    expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
  });
  expect(controlsChange).toHaveBeenCalledTimes(2);
  expect(store.getState().playback.elapsed).toBe(2);
});

it.each([
  "trajectory",
  "display lease",
  "session",
  "renderer",
  "tool",
] as const)("rejects wheel during a same-turn %s change", (change) => {
  const source = nativeTrajectory("world");
  const {
    canvas,
    getByTestId,
    store,
    actions,
    controlsChange,
    updateTrajectory,
    session,
    disconnectRenderer,
  } = mount({ desktop: true, source });
  act(() => {
    if (change === "trajectory")
      updateTrajectory({
        ...source,
        revision: source.revision + 1,
        timeline: { ...source.timeline!, duration_seconds: 100 },
      });
    if (change === "display lease")
      store.setState((state) => ({
        trajectoryWriteEpoch: state.trajectoryWriteEpoch + 1,
      }));
    if (change === "session") session("replacement");
    if (change === "renderer") disconnectRenderer();
    if (change === "tool") actions.setActiveTool("anchor-height");
    expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
    expect(fireEvent.wheel(getByTestId("marker-child"), { deltaY: 72 })).toBe(
      true,
    );
    expect(store.getState().playback.elapsed).toBe(0);
  });
  expect(controlsChange).not.toHaveBeenCalled();
});

it("does not give a retired canvas wheel ownership after a replacement presents", () => {
  const { canvas, overlay, connectRenderer, store } = mount({
    desktop: true,
    source: nativeTrajectory("world"),
  });
  const successor = overlay.appendChild(document.createElement("canvas"));
  expect(fireEvent.wheel(successor, { deltaY: 72 })).toBe(true);
  connectRenderer(successor);
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
  expect(fireEvent.wheel(successor, { deltaY: 72 })).toBe(false);
  expect(store.getState().playback.elapsed).toBe(1);
});

it.each(["route", "world"] as const)(
  "seeks native %s position and FOV on authored seconds with no legacy segments",
  (kind) => {
    const source = nativeTrajectory(kind);
    const { actions, store, canvas, scroller, pan, release, scroll, tap } =
      mount({ source });
    const timeline = createProjectTimeline(source);
    const current = () => {
      const { elapsed, touchRoute } = store.getState().playback;
      expect(touchRoute).toBeUndefined();
      return timeline.cameraAt(elapsed, touchRoute);
    };
    act(() => actions.setPlaybackFrame(timeline.frameAt(9)));
    expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(true);
    expect(scroller.scrollTop).toBe(648);
    const start = current();
    pan();
    scroll(720);
    expect(store.getState().playback.elapsed).toBe(10);
    expect(current().pose?.position).not.toEqual(start.pose?.position);
    expect(current().fov).toBe(50);
    release();
    scroll(792);
    expect(store.getState().playback.elapsed).toBe(11);
    pan();
    scroll(648);
    expect(store.getState().playback.elapsed).toBe(9);
    expect(current()).toEqual(start);
    scroll(44 * 72 + 10);
    expect(store.getState().playback.elapsed).toBe(44);
    scroll(-1);
    expect(store.getState().playback.elapsed).toBe(0);
    release();
    tap(canvas);
    tap(canvas);
    expect(store.getState().touchCameraLook).not.toBeNull();
  },
);

it("takes over Play on desktop canvas wheel without enabling touch controls", () => {
  const source = nativeTrajectory("world");
  const {
    actions,
    store,
    canvas,
    overlay,
    sibling,
    scroller,
    tap,
    controlsChange,
  } = mount({ desktop: true, source, inverted: true });
  const timeline = createProjectTimeline(source);
  act(() => {
    actions.setPlaybackFrame(timeline.frameAt(9));
    actions.setPlaying(true);
  });
  expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(false);
  tap();
  tap();
  expect(store.getState().touchCameraLook).toBeNull();
  expect(store.getState().playback.playing).toBe(true);
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(false);
  expect(store.getState().playback).toEqual({
    elapsed: 10,
    pathPosition: timeline.frameAt(10).pathPosition,
    playing: false,
  });
  expect(controlsChange).toHaveBeenCalledOnce();
  expect(timeline.poseAt(10)?.position.x).toBe(8);
  for (const [target, init] of [
    [overlay, { deltaY: 72 }],
    [sibling, { deltaY: 72 }],
    [canvas, { deltaX: 80, deltaY: 10 }],
    [canvas, { deltaY: 72, ctrlKey: true }],
    [canvas, { deltaY: 72, metaKey: true }],
    [canvas, { deltaY: 72, shiftKey: true }],
  ] satisfies [HTMLElement, WheelEventInit][]) {
    // Happy DOM's WheelEvent omits MouseEvent's modifier properties.
    const event = new MouseEvent("wheel", {
      ...init,
      bubbles: true,
      cancelable: true,
    });
    Object.assign(event, {
      deltaX: init.deltaX ?? 0,
      deltaY: init.deltaY,
      deltaMode: 0,
    });
    expect(fireEvent(target, event)).toBe(true);
  }
  expect(store.getState().playback.elapsed).toBe(10);
  act(() => {
    // Both events can arrive before React renders the new elapsed value.
    fireEvent.wheel(canvas, { deltaY: -36 });
    fireEvent.wheel(canvas, { deltaY: -36 });
  });
  expect(store.getState().playback.elapsed).toBe(9);
  expect(timeline.poseAt(9)?.position.x).toBe(9);
  fireEvent.wheel(canvas, { deltaY: 10_000 });
  expect(store.getState().playback.elapsed).toBe(44);
  const changes = controlsChange.mock.calls.length;
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
  expect(controlsChange).toHaveBeenCalledTimes(changes);
  act(() => actions.setPlaying(true));
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(false);
  expect(store.getState().playback).toMatchObject({
    elapsed: 44,
    playing: false,
  });
  fireEvent.wheel(canvas, { deltaY: -10_000 });
  expect(store.getState().playback.elapsed).toBe(0);
  act(() => actions.setCameraMode("orbit"));
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
  expect(store.getState().playback.elapsed).toBe(0);
});

it("signals only a committed desktop wheel seek, with its exact canvas", () => {
  const source = nativeTrajectory("world");
  const { actions, store, canvas, overlay, wheelAccepted } = mount({
    desktop: true,
    source,
  });
  const foreign = overlay.appendChild(document.createElement("canvas"));
  const wheel = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    deltaY: 72,
  });
  const stop = vi.spyOn(wheel, "stopPropagation");
  const observed = vi.fn();
  wheelAccepted.mockImplementationOnce(() => {
    observed(
      store.getState().playback.elapsed,
      wheel.defaultPrevented,
      stop.mock.calls.length,
    );
  });

  expect(fireEvent(canvas, wheel)).toBe(false);
  expect(observed).toHaveBeenCalledExactlyOnceWith(1, true, 1);
  expect(wheelAccepted).toHaveBeenCalledExactlyOnceWith({ canvas });

  const modified = new MouseEvent("wheel", {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
  });
  Object.assign(modified, { deltaMode: 0, deltaX: 0, deltaY: 72 });
  expect(fireEvent(canvas, modified)).toBe(true);
  expect(fireEvent.wheel(overlay, { deltaY: 72 })).toBe(true);
  expect(fireEvent.wheel(foreign, { deltaY: 72 })).toBe(true);
  act(() => actions.setPlaybackFrame(getProjectClock(source).frameAt(0)));
  expect(fireEvent.wheel(canvas, { deltaY: -72 })).toBe(true);
  expect(wheelAccepted).toHaveBeenCalledOnce();

  // The same clamped wheel is accepted when it actually pauses Play.
  act(() => actions.setPlaying(true));
  expect(fireEvent.wheel(canvas, { deltaY: -72 })).toBe(false);
  expect(wheelAccepted.mock.calls).toEqual([[{ canvas }], [{ canvas }]]);
  expect(store.getState().playback).toMatchObject({
    elapsed: 0,
    playing: false,
  });
});

it.each(
  ["label-child", "measurement-child", "marker-child"].flatMap((id) =>
    [false, true].map((wheelInverted) => ({ id, wheelInverted })),
  ),
)(
  "seeks exactly once from $id in both directions (inversion=$wheelInverted)",
  ({ id, wheelInverted }) => {
    const { getByTestId, canvas, store, wheelAccepted } = mount({
      desktop: true,
      source: nativeTrajectory("world"),
      wheelInverted,
    });
    const target = getByTestId(id);
    const direction = wheelInverted ? -1 : 1;
    expect(fireEvent.wheel(target, { deltaY: direction * 72 })).toBe(false);
    expect(store.getState().playback.elapsed).toBe(1);
    expect(fireEvent.wheel(target, { deltaY: -direction * 36 })).toBe(false);
    expect(store.getState().playback.elapsed).toBe(0.5);
    const scroll = getByTestId("scroll-child");
    Object.defineProperties(scroll.parentElement!, {
      clientHeight: { value: 40 },
      scrollHeight: { value: 100 },
    });
    for (const deltaY of [-72, 72])
      expect(fireEvent.wheel(scroll, { deltaY })).toBe(true);
    expect(store.getState().playback.elapsed).toBe(0.5);
    expect(wheelAccepted.mock.calls).toEqual([[{ canvas }], [{ canvas }]]);
  },
);

it("hands marker wheel from a still-connected Orbit to live Camera View", () => {
  const {
    actions,
    canvas,
    getByTestId,
    markerActivated,
    presentCamera,
    scroller,
    sibling,
    store,
    wheelAccepted,
  } = mount({
    desktop: true,
    orbit: true,
    withOrbitControls: true,
    source: nativeTrajectory("world"),
  });
  const marker = getByTestId("marker-child");
  const renderer = getByTestId("renderer");
  expect(actions.observeCameraMode).toHaveBeenCalledTimes(2);
  const orbit = mountedOrbit;
  const position = () => orbit.object.position.toArray();
  const before = position();
  expect(fireEvent.wheel(marker, { deltaY: 72 })).toBe(false);
  expect(position()).not.toEqual(before);
  expect(store.getState().playback.elapsed).toBe(0);

  const atOrbit = position();
  act(() => {
    actions.setCameraMode("trajectory");
    expect(orbit.domElement).toBe(renderer);
    expect(scroller.hasAttribute("data-desktop-camera-wheel")).toBe(false);
    expect(fireEvent.wheel(marker, { deltaY: 72 })).toBe(false);
    // Both must hold: one seek and no change to the retired Orbit camera.
    expect({
      elapsed: store.getState().playback.elapsed,
      position: position(),
    }).toEqual({ elapsed: 1, position: atOrbit });
    expect(wheelAccepted).toHaveBeenCalledExactlyOnceWith({ canvas });
    fireEvent.click(marker);
    expect(markerActivated).toHaveBeenCalledOnce();

    const zoom = new MouseEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
    });
    Object.assign(zoom, { deltaMode: 0, deltaX: 0, deltaY: 72 });
    expect(fireEvent(marker, zoom)).toBe(true);
    const scrollChild = getByTestId("scroll-child");
    Object.defineProperties(scrollChild.parentElement!, {
      clientHeight: { value: 40 },
      scrollHeight: { value: 100 },
    });
    const localStop = getByTestId("locally-owned");
    const localCancel = getByTestId("label-child");
    localStop.addEventListener("wheel", (event) => event.stopPropagation(), {
      once: true,
    });
    localCancel.addEventListener("wheel", (event) => event.preventDefault(), {
      once: true,
    });
    for (const target of [
      scrollChild,
      getByTestId("field"),
      getByTestId("foreign-marker"),
      localStop,
      sibling,
    ]) {
      expect(fireEvent.wheel(target, { deltaY: 72 })).toBe(true);
    }
    expect(fireEvent.wheel(localCancel, { deltaY: 72 })).toBe(false);
    // The marker is in the right DOM host, but an unpresented clock can't seek.
    presentCamera(true);
    expect(fireEvent.wheel(marker, { deltaY: 72 })).toBe(true);
    presentCamera();
    expect(store.getState().playback.elapsed).toBe(1);
    expect(position()).toEqual(atOrbit);

    actions.setCameraMode("orbit");
    expect(orbit.domElement).toBe(renderer);
    expect(fireEvent.wheel(marker, { deltaY: -72 })).toBe(false);
    expect(position()).not.toEqual(atOrbit);
    expect(store.getState().playback.elapsed).toBe(1);
    expect(wheelAccepted).toHaveBeenCalledOnce();
  });

  // Exercise an actual teardown and remount as well as the same-turn reversal.
  act(() => actions.setCameraMode("trajectory"));
  expect(fireEvent.wheel(marker, { deltaY: -36 })).toBe(false);
  act(() => actions.setCameraMode("orbit"));
  expect(mountedOrbit).not.toBe(orbit);
  expect(orbit.enableZoom).toBe(false);
  const remounted = mountedOrbit.object.position.toArray();
  expect(fireEvent.wheel(marker, { deltaY: 72 })).toBe(false);
  expect(mountedOrbit.object.position.toArray()).not.toEqual(remounted);
  expect(store.getState().playback.elapsed).toBe(0.5);
  expect(wheelAccepted.mock.calls).toEqual([[{ canvas }], [{ canvas }]]);
});

it("leaves wheel with nested scroll, inputs, local listeners and other renderers", () => {
  const { getByTestId, store, wheelAccepted, scroller } = mount({
    desktop: true,
    source: nativeTrajectory("world"),
  });
  const local = getByTestId("locally-owned");
  local.addEventListener("wheel", (event) => event.stopPropagation());
  Object.defineProperties(getByTestId("scroll-child").parentElement!, {
    clientHeight: { value: 40 },
    scrollHeight: { value: 100 },
  });
  const reached = vi.fn();
  scroller.addEventListener("wheel", reached);
  for (const id of [
    "scroll-child",
    "field",
    "foreign-marker",
    "locally-owned",
  ]) {
    expect(fireEvent.wheel(getByTestId(id), { deltaY: 72 })).toBe(true);
  }
  expect(reached).toHaveBeenCalledTimes(3);
  expect(store.getState().playback.elapsed).toBe(0);
  expect(wheelAccepted).not.toHaveBeenCalled();
});

it("keeps modified wheel and retired overlay listeners from owning travel", () => {
  const { getByTestId, wheelAccepted, scroller, unmount } = mount({
    desktop: true,
    source: nativeTrajectory("world"),
  });
  const marker = getByTestId("marker-child");
  const zoom = new MouseEvent("wheel", {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
  });
  Object.assign(zoom, { deltaMode: 0, deltaX: 0, deltaY: 72 });
  expect(fireEvent(marker, zoom)).toBe(true);
  const remove = vi.spyOn(scroller, "removeEventListener");
  unmount();
  expect(remove.mock.calls.filter(([kind]) => kind === "wheel")).toEqual([
    ["wheel", expect.any(Function), true],
    ["wheel", expect.any(Function)],
  ]);
  expect(wheelAccepted).not.toHaveBeenCalled();
});

it("keeps the existing geometric override for a legacy desktop wheel seek", () => {
  const { store, canvas, getByTestId } = mount({ desktop: true });
  fireEvent.wheel(canvas, { deltaY: 72 });
  expect(store.getState().playback).toMatchObject({
    elapsed: 9,
    pathPosition: 0.9,
    touchRoute: {
      projectId: trajectory.project_id,
      revision: trajectory.revision,
      progress: 0.9,
    },
  });
  fireEvent.wheel(getByTestId("marker-child"), { deltaY: -72 });
  expect(store.getState().playback.touchRoute?.progress).toBe(0.8);
});

it("uses the native clock and no geometric override even with legacy geometry present", () => {
  const native = nativeTrajectory("world");
  const source: CompiledTrajectory = {
    ...legacyFixture,
    timeline: { ...native.timeline!, camera_progress: "legacy" },
  };
  const { actions, store, scroller, pan, scroll } = mount({
    source,
    inverted: true,
  });
  const clock = getProjectClock(source);
  act(() => actions.setPlaybackFrame(clock.frameAt(2)));
  expect(scroller.scrollTop).toBe(42 * 72);
  pan();
  scroll(43 * 72);
  const { elapsed, pathPosition, touchRoute } = store.getState().playback;
  expect(elapsed).toBeCloseTo(1);
  expect(pathPosition).toBeCloseTo(clock.frameAt(1).pathPosition);
  expect(touchRoute).toBeUndefined();
});

it.each(["project", "revision", "mode", "Play", "seek"])(
  "rejects a native fling delivered after %s handoff",
  (handoff) => {
    const source = nativeTrajectory("world");
    const { actions, store, pan, release, scroll, replaceTrajectory } = mount({
      source,
    });
    const clock = getProjectClock(source);
    act(() => actions.setPlaybackFrame(clock.frameAt(9)));
    pan();
    scroll(720);
    release();
    if (handoff === "project" || handoff === "revision") {
      replaceTrajectory(
        handoff === "project"
          ? { ...source, project_id: "different" }
          : { ...source, revision: source.revision + 1 },
      );
      scroll(792);
    } else {
      act(() => {
        if (handoff === "Play") actions.setPlaying(true);
        else if (handoff === "seek") actions.setPlaybackFrame(clock.frameAt(5));
        else {
          actions.setCameraMode("orbit");
          actions.setCameraMode("trajectory");
        }
        scroll(792);
      });
    }
    const elapsed = handoff === "seek" ? 5 : 10;
    expect(store.getState().playback).toEqual({
      elapsed,
      pathPosition: clock.frameAt(elapsed).pathPosition,
      playing: handoff === "Play",
    });
  },
);

it.each(["duration-only", "static", "recording", "tool", "review"])(
  "leaves camera navigation disabled for %s",
  (state) => {
    const source = nativeTrajectory("world");
    if (state === "duration-only")
      source.timeline = { duration_seconds: 44, camera_progress: null };
    if (state === "static") {
      source.timeline!.camera_position!.keys =
        source.timeline!.camera_position!.keys.slice(0, 1);
      delete source.timeline!.camera_fov;
    }
    for (const desktop of [false, true]) {
      const { actions, store, canvas, pan, scroll, scroller, unmount } = mount({
        source,
        desktop,
        recording: state === "recording",
      });
      if (state === "tool") act(() => actions.setActiveTool("anchor-height"));
      if (state === "review") {
        act(() =>
          store.setState({
            sceneReview: {
              intent: {
                projectId: source.project_id,
                layout: desktop ? "desktop" : "mobile",
                selection: { kind: "comment", id: "pin" },
                signal: new AbortController().signal,
              },
              snapshot: null,
              after: null,
              rendered: false,
            },
          }),
        );
      }
      expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(false);
      expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
      pan();
      scroll(72);
      expect(store.getState().playback.elapsed).toBe(0);
      unmount();
    }
  },
);

it.each([false, true])(
  "travels monotonically across reverse or held authored progress (hold=%s)",
  (held) => {
    const { store, pan, release, scroll, scroller } = mount({ held });
    expect(scroller.scrollTop).toBe(576);
    pan();
    scroll(648);
    expect(store.getState().playback.touchRoute?.progress).toBe(0.9);
    release();
    scroll(684);
    expect(store.getState().playback.touchRoute?.progress).toBe(0.95);
    scroll(999);
    expect(store.getState().playback.touchRoute?.progress).toBe(1);
  },
);

it("uses authored progress for the scroll thumb and reverses the manual travel when inverted", () => {
  const { actions, store, pan, scroll, scroller } = mount({
    inverted: true,
    wheelInverted: true,
  });
  expect(scroller.scrollTop).toBeCloseTo(144);
  act(() => actions.setPlaybackFrame(getProjectClock(trajectory).frameAt(5)));
  expect(scroller.scrollTop).toBeCloseTo(360);
  pan();
  scroll(432);
  expect(store.getState().playback.touchRoute?.progress).toBe(0.4);
  act(() => actions.setCameraMode("orbit"));
  expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(false);
});

it("ignores mouse wheel and arbitrary scroll, without pausing playback", () => {
  const { actions, store, canvas, pan, scroll, controlsChange } = mount();
  act(() => actions.setPlaying(true));
  fireEvent.wheel(canvas, { deltaY: 72 });
  scroll(648);
  expect(store.getState().playback).toEqual({
    elapsed: 0,
    pathPosition: 0,
    playing: true,
  });
  expect(controlsChange).not.toHaveBeenCalled();
  pan();
  scroll(648);
  expect(controlsChange).toHaveBeenCalledTimes(1);
});

it("blocks touch travel and look while a Camera View comment owns the frame", () => {
  const { actions, store, canvas, scroller, tap, pan, scroll, controlsChange } =
    mount();
  const draft: MobilePointSelection = {
    kind: "surface",
    modelId: null,
    hit: { position: [0, 0, 0], normal: [0, 1, 0] },
  };
  act(() => actions.selectMobilePoint(draft));
  expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(false);
  expect(scroller.querySelector("canvas")).toBe(canvas);
  tap();
  tap();
  pan();
  scroll(648);
  expect(controlsChange).not.toHaveBeenCalled();
  expect(store.getState().touchCameraLook).toBeNull();
  expect(store.getState().playback.touchRoute).toBeUndefined();
  act(() => actions.closeMobilePoint(draft));
  expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(true);
  pan();
  scroll(648);
  expect(store.getState().playback.touchRoute?.progress).toBe(0.9);
});

it.each(["Play", "seek"])(
  "retires fling writes immediately on explicit %s",
  (command) => {
    const { actions, store, pan, release, scroll } = mount();
    pan();
    scroll(648);
    release();
    const clock = getProjectClock(trajectory);
    act(() => {
      if (command === "Play") actions.setPlaying(true);
      else actions.setPlaybackFrame(clock.frameAt(2));
      // Dispatch before React can commit the new command state to the surface.
      scroll(684);
    });
    expect(store.getState().playback).toMatchObject({
      elapsed: command === "Play" ? 9 : 2,
      playing: command === "Play",
    });
    expect(store.getState().playback.touchRoute).toBeUndefined();
    if (command === "Play") {
      act(() => actions.advancePlayback(0.5, clock.duration, clock.frameAt));
      expect(store.getState().playback.elapsed).toBe(9.5);
    }
    pan();
    scroll(360);
    expect(store.getState().playback.touchRoute?.progress).toBe(0.5);
  },
);

it("keeps a fresh tap when an old fling delivers a queued scroll before pointerup", () => {
  const { store, canvas, scroll, pan, release, primary, tap } = mount();
  pan();
  scroll(648);
  release();
  fireEvent.pointerDown(canvas, primary);
  fireEvent.touchStart(canvas, {
    touches: [{ identifier: 1, clientX: 0, clientY: 0 }],
  });
  scroll(684);
  expect(store.getState().playback.touchRoute?.progress).toBe(0.9);
  fireEvent.pointerUp(canvas, primary);
  release();
  tap();
  expect(store.getState().touchCameraLook).not.toBeNull();
});

it("retires tap sequences and active look drag on contacts at sibling controls", () => {
  const { actions, store, canvas, scroller, sibling, primary, tap } = mount();
  tap();
  tap(sibling);
  tap();
  expect(store.getState().touchCameraLook).toBeNull();
  tap();
  const entry = store.getState().touchCameraLook!.entry;
  act(() => actions.setTouchCameraLookOrigin(entry, 0));
  expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(false);

  const secondary = { ...primary, pointerId: 2, isPrimary: false };
  fireEvent.pointerDown(canvas, primary);
  fireEvent.pointerMove(canvas, { ...primary, clientX: 40, clientY: 20 });
  expect(store.getState().touchCameraLook).toMatchObject({
    yaw: -0.16,
    pitch: -0.08,
  });
  fireEvent.pointerDown(sibling, secondary);
  fireEvent.pointerMove(canvas, { ...primary, clientX: 80, clientY: 40 });
  fireEvent.pointerUp(sibling, secondary);
  fireEvent.pointerMove(canvas, { ...primary, clientX: 120, clientY: 60 });
  fireEvent.pointerUp(canvas, primary);
  expect(store.getState().touchCameraLook).toMatchObject({
    yaw: -0.16,
    pitch: -0.08,
  });
  fireEvent.pointerDown(canvas, primary);
  fireEvent.pointerMove(canvas, { ...primary, clientX: 10 });
  fireEvent.pointerUp(canvas, primary);
  expect(store.getState().touchCameraLook?.yaw).toBeCloseTo(-0.2);
});

it("retires look-around when route progress disappears but the timeline remains", () => {
  const { store, tap, loseRouteDriver } = mount();
  tap();
  tap();
  expect(store.getState().touchCameraLook).not.toBeNull();
  loseRouteDriver();
  expect(store.getState().touchCameraLook).toBeNull();
  expect(store.getState().camera.cameraMode).toBe("trajectory");
});

it("reverses native desktop travel live, preserving clamps, takeover and touch independence", () => {
  const source = nativeTrajectory("world");
  const { actions, canvas, store, setWheelInverted } = mount({
    desktop: true,
    source,
    inverted: true,
  });
  const clock = getProjectClock(source);
  act(() => actions.setPlaybackFrame(clock.frameAt(9)));
  fireEvent.wheel(canvas, { deltaY: 72 });
  expect(store.getState().playback.elapsed).toBe(10);
  setWheelInverted(true);
  act(() => actions.setPlaying(true));
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(false);
  expect(store.getState().playback).toMatchObject({
    elapsed: 9,
    playing: false,
  });
  expect(createProjectTimeline(source).poseAt(9)?.position.x).toBe(9);
  fireEvent.wheel(canvas, { deltaY: -72 });
  expect(store.getState().playback.elapsed).toBe(10);
  fireEvent.wheel(canvas, { deltaY: 10_000 });
  expect(store.getState().playback.elapsed).toBe(0);
  expect(fireEvent.wheel(canvas, { deltaY: 72 })).toBe(true);
  fireEvent.wheel(canvas, { deltaY: -10_000 });
  expect(store.getState().playback.elapsed).toBe(44);
  setWheelInverted(false);
  fireEvent.wheel(canvas, { deltaY: -72 });
  expect(store.getState().playback.elapsed).toBe(43);
});

it("reverses legacy desktop manual progress and clamps to the opposite endpoint", () => {
  const { canvas, store } = mount({ desktop: true, wheelInverted: true });
  fireEvent.wheel(canvas, { deltaY: 72 });
  expect(store.getState().playback.touchRoute?.progress).toBeCloseTo(0.7);
  fireEvent.wheel(canvas, { deltaY: -72 });
  expect(store.getState().playback.touchRoute?.progress).toBeCloseTo(0.8);
  fireEvent.wheel(canvas, { deltaY: 10_000 });
  expect(store.getState().playback.touchRoute?.progress).toBe(0);
});

it("does not invert ordinary mobile scrolling when only wheel inversion is enabled", () => {
  const { pan, scroll, scroller, store } = mount({ wheelInverted: true });
  expect(scroller.scrollTop).toBeCloseTo(576);
  pan();
  scroll(648);
  expect(store.getState().playback.touchRoute?.progress).toBeCloseTo(0.9);
});
