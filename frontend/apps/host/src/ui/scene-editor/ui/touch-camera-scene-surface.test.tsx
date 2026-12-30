// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import { getProjectClock } from "@camera-path/trajectory-math";
import { ViewportProvider } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { legacyFixture } from "@camera-path/trajectory-math/lib/project-timeline-legacy-fixture";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TouchCameraSceneSurface } from "./touch-camera-scene-surface";

let trajectory: CompiledTrajectory;
vi.mock("@camera-path/api/resources", () => ({
  useDisplayedTrajectory: () => ({ trajectory }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => true,
}));
afterEach(cleanup);

function mount({ inverted = false, held = false } = {}) {
  trajectory = {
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
          <TouchCameraSceneSurface inverted={inverted}>
            <canvas data-testid="canvas" />
          </TouchCameraSceneSurface>
        </ViewportProvider>
        <button data-testid="sibling">Timeline control</button>
      </EditorActionsProvider>
    </EditorStoreProvider>
  );
  const { getByTestId, rerender } = render(view());
  const canvas = getByTestId("canvas");
  const sibling = getByTestId("sibling");
  const scroller = canvas.closest<HTMLDivElement>(
    "[data-touch-camera-scroll]",
  )!;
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
    scroller,
    scroll,
    pan,
    release,
    sibling,
    primary,
    tap,
    loseRouteDriver,
    controlsChange,
  };
}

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
