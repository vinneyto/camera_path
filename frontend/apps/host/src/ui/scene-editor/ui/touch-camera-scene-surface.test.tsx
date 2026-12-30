// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TouchCameraSceneSurface } from "./touch-camera-scene-surface";

const state = vi.hoisted(() => ({
  mobile: true,
  mode: "trajectory",
  elapsed: 0,
  playing: false,
  seek: vi.fn(),
  play: vi.fn(),
}));
vi.mock("@camera-path/actions", () => ({
  useEditorActions: () => ({
    setPlaying: state.play,
    setPlaybackFrame: state.seek,
  }),
}));
vi.mock("@camera-path/actions/use-scene-write-guard", () => ({
  useSceneWriteGuard: () => () => true,
}));
vi.mock("@camera-path/api/resources", () => ({
  useDisplayedTrajectory: () => ({ trajectory: { position_segments: [{}] } }),
}));
vi.mock("@camera-path/scene-runtime/viewport/use-mobile-scene", () => ({
  useMobileScene: () => state.mobile,
}));
vi.mock("@camera-path/store", () => ({
  useCameraState: () => ({ cameraMode: state.mode }),
  useEditorTool: () => ({ activeTool: null }),
  useMobilePointSelection: () => null,
  usePlaybackState: () => ({ elapsed: state.elapsed, playing: state.playing }),
  useSceneReviewActive: () => false,
}));
vi.mock("@camera-path/trajectory-math", () => ({
  getProjectClock: () => ({
    duration: 10,
    frameAt: (elapsed: number) => ({ elapsed, cameraProgress: elapsed / 10 }),
  }),
}));

afterEach(() => {
  cleanup();
  state.mode = "trajectory";
  state.mobile = true;
  state.elapsed = 0;
  state.playing = false;
  state.seek.mockClear();
  state.play.mockClear();
});

it("uses native scroll position to seek, pauses playback, and clamps the route", () => {
  state.playing = true;
  const { container } = render(
    <TouchCameraSceneSurface>
      <canvas />
    </TouchCameraSceneSurface>,
  );
  const scroller = container.querySelector<HTMLDivElement>(
    "[data-touch-camera-scroll]",
  )!;
  fireEvent.pointerDown(container.querySelector("canvas")!, {
    pointerType: "touch",
  });
  expect(state.play).toHaveBeenCalledWith(false);
  scroller.scrollTop = 216;
  fireEvent.scroll(scroller);
  expect(state.seek).toHaveBeenCalledWith({ elapsed: 3, cameraProgress: 0.3 });
  scroller.scrollTop = 999;
  fireEvent.scroll(scroller);
  expect(state.seek).toHaveBeenLastCalledWith({
    elapsed: 10,
    cameraProgress: 1,
  });
});

it("inverts scroll direction and follows an external seek without feeding it back", () => {
  state.elapsed = 6;
  const { container, rerender } = render(
    <TouchCameraSceneSurface inverted>
      <canvas />
    </TouchCameraSceneSurface>,
  );
  const scroller = container.querySelector<HTMLDivElement>(
    "[data-touch-camera-scroll]",
  )!;
  expect(scroller.scrollTop).toBe(288);
  fireEvent.scroll(scroller);
  expect(state.seek).not.toHaveBeenCalled();
  scroller.scrollTop = 360;
  fireEvent.scroll(scroller);
  expect(state.seek).toHaveBeenLastCalledWith({
    elapsed: 5,
    cameraProgress: 0.5,
  });
  state.mode = "orbit";
  rerender(
    <TouchCameraSceneSurface inverted>
      <canvas />
    </TouchCameraSceneSurface>,
  );
  expect(scroller.hasAttribute("data-touch-camera-scroll")).toBe(false);
  expect(container.querySelectorAll("canvas")).toHaveLength(1);
});
