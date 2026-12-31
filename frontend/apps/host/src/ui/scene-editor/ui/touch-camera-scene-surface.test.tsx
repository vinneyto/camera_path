// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import {
  createProjectTimeline,
  getProjectClock,
} from "@camera-path/trajectory-math";
import { ViewportProvider } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { legacyFixture } from "@camera-path/trajectory-math/lib/project-timeline-legacy-fixture";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TouchCameraSceneSurface } from "./touch-camera-scene-surface";

let trajectory: CompiledTrajectory;
let mobile: boolean;
vi.mock("@camera-path/api/resources", () => ({
  useDisplayedTrajectory: () => ({ trajectory }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => mobile,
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
  held = false,
  desktop = false,
  source,
  recording,
}: {
  inverted?: boolean;
  held?: boolean;
  desktop?: boolean;
  source?: CompiledTrajectory;
  recording?: boolean;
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
  actions.setCameraMode("trajectory");
  const controlsChange = vi.fn();
  function ObserveControls() {
    useSceneEvent("controlsChange", controlsChange);
    return null;
  }
  const view = () => (
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <ViewportProvider>
          <ObserveControls />
          <TouchCameraSceneSurface inverted={inverted} recording={recording}>
            <canvas data-testid="canvas" />
            <div data-testid="overlay">Scene overlay</div>
          </TouchCameraSceneSurface>
        </ViewportProvider>
        <button data-testid="sibling">Timeline control</button>
      </EditorActionsProvider>
    </EditorStoreProvider>
  );
  const { getByTestId, rerender, unmount } = render(view());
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
    rerender(view());
  };
  return {
    actions,
    store,
    canvas,
    overlay,
    scroller,
    scroll,
    pan,
    release,
    sibling,
    primary,
    tap,
    loseRouteDriver,
    controlsChange,
    unmount,
    replaceTrajectory(next: CompiledTrajectory) {
      trajectory = next;
      rerender(view());
    },
  };
}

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

it("keeps the existing geometric override for a legacy desktop wheel seek", () => {
  const { store, canvas } = mount({ desktop: true });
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
  fireEvent.wheel(canvas, { deltaY: -72 });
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
  const { actions, store, pan, scroll, scroller } = mount({ inverted: true });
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
