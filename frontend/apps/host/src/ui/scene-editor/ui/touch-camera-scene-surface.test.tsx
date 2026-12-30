// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import { getProjectClock } from "@camera-path/trajectory-math";
import { legacyFixture } from "@camera-path/trajectory-math/lib/project-timeline-legacy-fixture";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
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
  const { getByTestId } = render(
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <TouchCameraSceneSurface inverted={inverted}>
          <canvas data-testid="canvas" />
        </TouchCameraSceneSurface>
      </EditorActionsProvider>
    </EditorStoreProvider>,
  );
  const canvas = getByTestId("canvas");
  const scroller = canvas.closest<HTMLDivElement>(
    "[data-touch-camera-scroll]",
  )!;
  const touch = (clientY: number) => ({ identifier: 1, clientX: 100, clientY });
  const scroll = (top: number) => {
    scroller.scrollTop = top;
    fireEvent.scroll(scroller);
  };
  const pan = () => {
    fireEvent.pointerDown(canvas, { pointerType: "touch" });
    fireEvent.touchStart(canvas, { touches: [touch(100)] });
    fireEvent.touchMove(canvas, { touches: [touch(60)] });
  };
  const release = () => fireEvent.touchEnd(canvas, { touches: [] });
  return { actions, store, canvas, scroller, scroll, pan, release };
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
  const { actions, store, canvas, scroll } = mount();
  act(() => actions.setPlaying(true));
  fireEvent.wheel(canvas, { deltaY: 72 });
  scroll(648);
  expect(store.getState().playback).toEqual({
    elapsed: 0,
    pathPosition: 0,
    playing: true,
  });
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
