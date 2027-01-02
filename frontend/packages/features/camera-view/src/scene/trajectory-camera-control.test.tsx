// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { Euler, PerspectiveCamera, Quaternion, Vector3 } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { TrajectoryPoseProvider } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import type { ViewportFrameCapture } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import type { SceneEvents } from "@camera-path/scene-runtime/viewport/scene-events";
import {
  ViewportProvider,
  useViewportServices,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  createProjectTimeline,
  getProjectClock,
  type CompiledTrajectory,
} from "@camera-path/trajectory-math";
import { applyCameraOrientation } from "@camera-path/trajectory-math/lib/apply-camera-orientation";
import { legacyFixture } from "@camera-path/trajectory-math/lib/project-timeline-legacy-fixture";
import { TrajectoryCameraControl } from "./trajectory-camera-control";
import { useDesktopCameraLook } from "./use-desktop-camera-look";

const tick = vi.hoisted(() => ({
  camera: null as PerspectiveCamera | null,
  canvas: null as HTMLCanvasElement | null,
  callbacks: new Map<number, () => void>(),
  invalidate: vi.fn(),
}));
vi.mock("@react-three/fiber", () => {
  const get = () => ({ camera: tick.camera });
  return {
    useThree: (
      select: (state: {
        camera: PerspectiveCamera | null;
        gl: { domElement: HTMLCanvasElement | null };
        get: typeof get;
        invalidate: typeof tick.invalidate;
      }) => unknown,
    ) =>
      select({
        camera: tick.camera,
        gl: { domElement: tick.canvas },
        get,
        invalidate: tick.invalidate,
      }),
    useFrame: (frame: () => void, priority: number) => {
      useLayoutEffect(() => {
        tick.callbacks.set(priority, frame);
        return () => {
          tick.callbacks.delete(priority);
        };
      }, [frame, priority]);
    },
  };
});
afterEach(() => {
  cleanup();
  tick.invalidate.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const offsets = { yaw_deg: 30, pitch_deg: 19, roll_deg: -13 };
const later = { yaw_deg: 60, pitch_deg: -16, roll_deg: 8 };
const authored = {
  kind: "camera_orientation",
  keys: [
    { id: "same-offset", time_seconds: 2, orientation: offsets },
    { id: "later-offset", time_seconds: 5, orientation: later },
  ],
} as const;

function mountCamera(initial = route, allowDesktopLook = false) {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  actions.setCameraMode("trajectory");
  let camera = new PerspectiveCamera();
  camera.position.set(1, 2, 7);
  camera.lookAt(1, 4, 0);
  tick.camera = camera;
  const surface = document.createElement("div");
  surface.setAttribute("data-scene-input-surface", "");
  document.body.append(surface);
  const container = document.createElement("div");
  surface.append(container);
  const overlay = document.createElement("button");
  surface.append(overlay);
  const canvas = () => {
    const canvas = document.createElement("canvas");
    const captured = new Set<number>();
    canvas.setPointerCapture = vi.fn((id) => captured.add(id));
    canvas.hasPointerCapture = vi.fn((id) => captured.has(id));
    canvas.releasePointerCapture = vi.fn((id) => {
      captured.delete(id);
    });
    surface.append(canvas);
    return canvas;
  };
  tick.canvas = canvas();
  let events: SceneEvents;
  let capture: ViewportFrameCapture;
  function CaptureEvents() {
    const { events: mountedEvents, frameCapture } = useViewportServices();
    const mountedCanvas = tick.canvas!;
    useLayoutEffect(() => {
      events = mountedEvents;
      capture = frameCapture;
      return frameCapture.connect(
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        mountedCanvas,
      );
    }, [mountedEvents, frameCapture, mountedCanvas]);
    return null;
  }
  const pose = () => ({
    position: camera.position.toArray(),
    orientation: camera.quaternion.toArray(),
    up: camera.up.toArray(),
  });
  const manual = pose();
  function MountedCamera({ active }: { active: boolean }) {
    const sampleDesktopLook = useDesktopCameraLook(allowDesktopLook && active);
    return active ? (
      <TrajectoryCameraControl sampleDesktopLook={sampleDesktopLook} />
    ) : null;
  }
  const view = (trajectory: CompiledTrajectory, active: boolean) => (
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <ViewportProvider>
          <CaptureEvents />
          <TrajectoryPoseProvider trajectory={trajectory}>
            <MountedCamera active={active} />
          </TrajectoryPoseProvider>
        </ViewportProvider>
      </EditorActionsProvider>
    </EditorStoreProvider>
  );
  let committedTrajectory = initial;
  const mount = render(view(initial, true), { container });
  const frame = () => {
    tick.callbacks.get(-2)?.();
    tick.callbacks.get(-1)?.();
    return pose();
  };
  return {
    actions,
    store,
    manual,
    pose,
    frame,
    present: (
      wrong = false,
      source: NonNullable<
        Parameters<ViewportFrameCapture["recordView"]>[2]
      > | null = {
        trajectory: committedTrajectory,
        isCurrent: () => true,
      },
    ) =>
      capture.recordView(
        {
          version: 1,
          css_width: 800,
          css_height: 400,
          raster_width: 800,
          raster_height: 400,
          view_matrix: wrong
            ? new Array(16).fill(0)
            : camera.matrixWorldInverse.toArray(),
          projection_matrix: camera.projectionMatrix.toArray(),
          ndc_depth: "minus_one_to_one",
        },
        store.getState().playback.elapsed,
        source ?? undefined,
        { playback: store.getState().playback },
      ),
    createCommentPlacementFrame: () => capture.createCommentPlacementFrame(),
    overlay,
    surface,
    get events() {
      return events;
    },
    get camera() {
      return camera;
    },
    get canvas() {
      return tick.canvas!;
    },
    replaceRenderer: (next: CompiledTrajectory) => {
      const previous = tick.canvas!;
      tick.canvas = canvas();
      camera = tick.camera = new PerspectiveCamera();
      committedTrajectory = next;
      mount.rerender(view(next, true));
      return previous;
    },
    update: (trajectory: CompiledTrajectory, active = true) => {
      committedTrajectory = trajectory;
      mount.rerender(view(trajectory, active));
    },
    seek: (elapsed: number) => {
      store.setState((state) => ({ playback: { ...state.playback, elapsed } }));
      return frame();
    },
  };
}

const route: CompiledTrajectory = {
  ...legacyFixture,
  camera_track: {
    ...legacyFixture.camera_track, // non-collinear follow-path/look-at interpolation
    default_orientation: offsets,
    orientation_keyframes: [],
  },
  timeline: {
    duration_seconds: 7.3,
    camera_progress: "legacy",
    orientation: "legacy",
    depth_of_field: "legacy",
  },
};

it("requests the owning viewport draw for paused seeks and play ticks without React cursor subscriptions", () => {
  let pending = false;
  tick.invalidate.mockImplementation(() => {
    pending = true;
  });
  const { actions, store, frame, pose } = mountCamera();
  const clock = getProjectClock(route);
  const timeline = createProjectTimeline(route);
  function drawExpected(seconds: number) {
    expect(pending).toBe(true);
    pending = false;
    frame();
    const expected = timeline.cameraAt(seconds).pose!;
    pose().position.forEach((value, i) =>
      expect(value).toBeCloseTo(expected.position.toArray()[i], 6),
    );
  }
  drawExpected(0);
  tick.invalidate.mockClear();
  act(() => {
    actions.setPlaybackFrame(clock.frameAt(1));
    actions.setPlaybackFrame(clock.frameAt(2));
  });
  drawExpected(2); // One pending draw consumes the latest, not the first seek.
  expect(tick.invalidate).toHaveBeenCalledTimes(2);

  act(() => actions.setPlaybackFrame(clock.frameAt(1.5)));
  drawExpected(1.5); // Keyboard/paused seek.
  act(() => actions.setPlaying(true));
  drawExpected(1.5);
  act(() => actions.advancePlayback(0.5, clock.duration, clock.frameAt));
  drawExpected(2);
  act(() => actions.setPlaying(false));
  drawExpected(2);
  tick.invalidate.mockClear();
  act(() => store.setState((state) => ({ tool: { ...state.tool } })));
  expect(tick.invalidate).not.toHaveBeenCalled();
  cleanup();
  tick.invalidate.mockClear();
  actions.setPlaybackFrame(clock.frameAt(3));
  expect(tick.invalidate).not.toHaveBeenCalled();
});

it.each(["legacy", "authored"] as const)(
  "keeps the exact pitched/rolled mixed-aim pose when motion with %s orientation stops",
  (contributor) => {
    const { pose, manual, update, seek } = mountCamera();
    const moving = {
      ...route,
      timeline: {
        ...route.timeline!,
        orientation:
          contributor === "legacy"
            ? ("legacy" as const)
            : { ...authored, keys: [...authored.keys] },
      },
    };
    const stopped = {
      ...route,
      revision: 2,
      timeline: { ...moving.timeline, camera_progress: null },
    };
    const stationary = {
      ...stopped,
      revision: 3,
      timeline: {
        ...stopped.timeline,
        orientation: { ...authored, keys: [...authored.keys] },
      },
    };
    const fixedAim = createProjectTimeline({
      ...route,
      camera_track: {
        ...route.camera_track,
        default_orientation: { yaw_deg: 0, pitch_deg: 0, roll_deg: 0 },
      },
    }).poseAt(2)!;
    update(moving);
    expect(seek(1).position).not.toEqual(seek(2).position);
    const last = pose();
    expect(last.orientation).not.toEqual(fixedAim.quaternion.toArray());
    update(stopped);
    expect(seek(2)).toEqual(last);
    update(stationary);
    expect(seek(2)).toEqual(last);
    const desired = applyCameraOrientation(fixedAim.quaternion, later);
    expect(seek(5)).toEqual({
      position: last.position,
      orientation: desired.toArray(),
      up: new Vector3(0, 1, 0).applyQuaternion(desired).toArray(),
    });
    expect(seek(2)).toEqual(last);
    const laterPose = seek(5);
    update({
      ...stationary,
      revision: 4,
      timeline: { ...stationary.timeline, orientation: "legacy" },
    });
    expect(seek(2)).toEqual(laterPose);
    update({ ...stationary, revision: 5 });
    expect(seek(2)).toEqual(last);
    update(stopped, false);
    expect(pose()).toEqual(manual);
  },
);

it.each(["project", "route", "aim"] as const)(
  "does not reuse a held basis across a %s change",
  (scope) => {
    const { manual, update, seek } = mountCamera();
    const last = seek(2);
    const stopped: CompiledTrajectory = {
      ...route,
      project_id: scope === "project" ? "different-project" : route.project_id,
      position_segments:
        scope === "route"
          ? [{ ...route.position_segments[0], p3: [8, 3, 5] }]
          : route.position_segments,
      camera_track:
        scope === "aim"
          ? { ...route.camera_track, world_up: [0, 0, 1] }
          : route.camera_track,
      revision: 2,
      timeline: { ...route.timeline!, camera_progress: null },
    };
    update(stopped);
    expect(seek(3)).toEqual(last); // Losing the basis is not itself a camera write.
    update({
      ...stopped,
      revision: 3,
      timeline: {
        ...stopped.timeline!,
        orientation: { ...authored, keys: [...authored.keys] },
      },
    });
    const desired = applyCameraOrientation(
      new Quaternion(...manual.orientation),
      offsets,
    );
    expect(seek(2)).toEqual({
      position: last.position,
      orientation: desired.toArray(),
      up: new Vector3(0, 1, 0).applyQuaternion(desired).toArray(),
    });
  },
);

it("holds position and restores the authored orientation after looking around", () => {
  const { actions, seek } = mountCamera();
  const authoredPose = seek(2);
  act(() => actions.toggleTouchCameraLook());
  expect(
    new Quaternion(...seek(2).orientation).angleTo(
      new Quaternion(...authoredPose.orientation),
    ),
  ).toBeLessThan(1e-6);
  act(() => actions.moveTouchCameraLook(0.4, -0.3));
  const turnedPose = seek(4);
  expect(turnedPose.position).toEqual(authoredPose.position);
  expect(turnedPose.orientation).not.toEqual(authoredPose.orientation);
  act(() => actions.endTouchCameraLook());
  expect(seek(2)).toEqual(authoredPose);
});

it("restores the complete entry pose when the route loses its authored camera driver", () => {
  const { actions, seek, update } = mountCamera();
  const entry = seek(2);
  act(() => actions.toggleTouchCameraLook());
  act(() => actions.moveTouchCameraLook(0.5, 0.25));
  expect(seek(2).orientation).not.toEqual(entry.orientation);
  update({
    ...route,
    revision: 2,
    timeline: { ...route.timeline!, camera_progress: null },
  });
  act(() => actions.endTouchCameraLook());
  expect(seek(2)).toEqual(entry);
  expect(seek(3)).toEqual(entry);
});

it.each([-1, 1])(
  "clamps stored pitch and reacts immediately when reversing at pole %s",
  (direction) => {
    const { actions, store, seek } = mountCamera();
    seek(2);
    act(() => actions.toggleTouchCameraLook());
    const origin = store.getState().touchCameraLook?.originPitch;
    expect(origin).not.toBeNull();
    act(() => actions.moveTouchCameraLook(0, direction * 10));
    const limit = direction * (Math.PI / 2 - 0.001);
    expect(store.getState().touchCameraLook?.pitch).toBeCloseTo(
      limit - origin!,
    );
    const pitchAt = () =>
      new Euler(0, 0, 0, "YXZ").setFromQuaternion(
        new Quaternion(...seek(2).orientation),
      ).x;
    expect(pitchAt()).toBeCloseTo(limit, 5);
    act(() => actions.moveTouchCameraLook(0, -direction * 0.05));
    expect(pitchAt()).toBeCloseTo(limit - direction * 0.05, 5);
  },
);

const nativeRoute: CompiledTrajectory = {
  ...route,
  position_segments: [],
  arc_length_table: [],
  timeline: {
    duration_seconds: 7.3,
    camera_progress: null,
    camera_position: {
      kind: "camera_position",
      keys: [
        {
          id: "p0",
          time_seconds: 0,
          value: { kind: "world", position: [1, 2, 3] },
        },
        {
          id: "p1",
          time_seconds: 6,
          value: { kind: "world", position: [4, 2, -3] },
        },
      ],
    },
    camera_orientation: {
      kind: "camera_orientation",
      keys: [
        {
          id: "q0",
          time_seconds: 0,
          value: {
            kind: "quaternion",
            quaternion: new Quaternion()
              .setFromEuler(new Euler(0.5, 0.1, 0.3))
              .toArray(),
          },
        },
        {
          id: "q1",
          time_seconds: 6,
          value: {
            kind: "quaternion",
            quaternion: new Quaternion()
              .setFromEuler(new Euler(0.2, 1.5, -0.3))
              .toArray(),
          },
        },
      ],
    },
    camera_fov: {
      kind: "camera_fov",
      keys: [
        { id: "f0", time_seconds: 0, fov_degrees: 40 },
        { id: "f1", time_seconds: 6, fov_degrees: 80 },
      ],
    },
  },
};

const mouse = {
  pointerId: 1,
  pointerType: "mouse",
  isPrimary: true,
  button: 0,
  buttons: 1,
  clientX: 20,
  clientY: 20,
};

function drag(
  canvas: HTMLElement,
  options: PointerEventInit = {},
  release = true,
) {
  fireEvent.pointerDown(canvas, { ...mouse, ...options });
  fireEvent.pointerMove(canvas, {
    ...mouse,
    clientX: 130,
    clientY: 70,
    ...options,
  });
  if (release)
    fireEvent.pointerUp(canvas, {
      ...mouse,
      buttons: 0,
      clientX: 130,
      clientY: 70,
      ...options,
    });
}

it.each([route, nativeRoute])(
  "holds a drag and blends Play from the visible quaternion while authored playback advances ($timeline.camera_progress)",
  (trajectory) => {
    const mounted = mountCamera(trajectory, true);
    const { actions, canvas, store, frame, seek } = mounted;
    const clock = getProjectClock(trajectory);
    const authoredAt = createProjectTimeline(trajectory);
    vi.spyOn(performance, "now").mockReturnValue(0);
    const authored = seek(2);
    const playbackBefore = store.getState().playback;
    drag(canvas);
    const held = frame();
    expect(canvas.setPointerCapture).toHaveBeenCalledWith(1);
    expect(held.position).toEqual(authored.position);
    expect(held.orientation).not.toEqual(authored.orientation);
    expect(store.getState().playback).toBe(playbackBefore);
    expect(frame()).toEqual(held);

    act(() => actions.setPlaying(true));
    act(() => actions.advancePlayback(0.1, clock.duration, clock.frameAt));
    vi.mocked(performance.now).mockReturnValue(16);
    const first = frame();
    expect(store.getState().playback.elapsed).toBe(2.1);
    expect(first.position).toEqual(authoredAt.poseAt(2.1)!.position.toArray());
    expect(first.position).not.toEqual(held.position);
    expect(first.orientation).toEqual(held.orientation);
    act(() => actions.advancePlayback(0.1, clock.duration, clock.frameAt));
    vi.mocked(performance.now).mockReturnValue(116);
    const halfway = frame();
    const elapsed = store.getState().playback.elapsed;
    const currentTarget = authoredAt.poseAt(elapsed)!;
    expect(mounted.camera.fov).toBeCloseTo(authoredAt.at(elapsed).fov ?? 50);
    const expected = new Quaternion(...held.orientation).slerp(
      currentTarget.quaternion,
      0.5,
    );
    expect(
      new Quaternion(...halfway.orientation).angleTo(expected),
    ).toBeLessThan(1e-6);
    expect(
      new Vector3(...halfway.up).distanceTo(
        new Vector3(0, 1, 0).applyQuaternion(expected),
      ),
    ).toBeLessThan(1e-6);

    act(() => actions.setPlaying(false));
    act(() => actions.advancePlayback(1, clock.duration, clock.frameAt));
    vi.mocked(performance.now).mockReturnValue(216);
    const settled = frame();
    expect(store.getState().playback.elapsed).toBe(elapsed);
    expect(settled.position).toEqual(halfway.position);
    expect(settled.orientation).toEqual(currentTarget.quaternion.toArray());
    expect(settled).toEqual(seek(elapsed));
  },
);

it("keeps click, modifier, competing tool, overlay, recording, and non-mouse paths out of desktop look", () => {
  const { actions, canvas, overlay, surface, frame, seek } = mountCamera(
    route,
    true,
  );
  const authored = seek(2);
  const click = vi.fn();
  canvas.addEventListener("click", click);
  fireEvent.pointerDown(canvas, mouse);
  fireEvent.pointerMove(canvas, { ...mouse, clientX: 23 });
  fireEvent.pointerUp(canvas, { ...mouse, clientX: 23, buttons: 0 });
  fireEvent.click(canvas, { detail: 1 });
  expect(click).toHaveBeenCalledTimes(1);
  expect(frame()).toEqual(authored);

  for (const modifier of [
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { altKey: true },
  ]) {
    drag(canvas, modifier);
    fireEvent.click(canvas, { detail: 1, ...modifier });
    expect(frame()).toEqual(authored);
  }
  expect(click).toHaveBeenCalledTimes(5);
  drag(canvas, { pointerType: "touch" });
  drag(canvas, { pointerType: "pen" });
  drag(canvas, { button: 2, buttons: 2 });
  drag(overlay);
  expect(frame()).toEqual(authored);
  act(() => actions.setActiveTool("comment"));
  drag(canvas);
  expect(frame()).toEqual(authored);
  act(() => actions.setActiveTool(null));
  surface.setAttribute("data-project-recording", "true");
  drag(canvas);
  expect(frame()).toEqual(authored);
  surface.removeAttribute("data-project-recording");
  expect(canvas.setPointerCapture).not.toHaveBeenCalled();

  drag(canvas);
  fireEvent.click(canvas, { detail: 1 });
  expect(click).toHaveBeenCalledTimes(5);
  expect(frame().orientation).not.toEqual(authored.orientation);
});

it.each([
  ["tool", false],
  ["tool", true],
  ["mode", false],
  ["mode", true],
] as const)(
  "retires the %s-transition contact before React commits (recognized: %s)",
  (transition, recognized) => {
    const { actions, canvas, frame, seek, events } = mountCamera(route, true);
    const authored = seek(2);
    if (recognized) {
      drag(canvas, {}, false);
      expect(frame().orientation).not.toEqual(authored.orientation);
    } else {
      fireEvent.pointerDown(canvas, mouse);
    }
    const renderFrame = tick.callbacks.get(-1);
    act(() => {
      if (transition === "tool") actions.setActiveTool("comment");
      else actions.setCameraMode("orbit");
      expect(tick.callbacks.get(-1)).toBe(renderFrame);
      expect(canvas.hasPointerCapture(1)).toBe(false);
      // Even a receipt reaching this old listener cannot preserve its offset.
      if (recognized) events.emit("cameraWheelTravelAccepted", { canvas });
      expect(frame()).toEqual(authored);

      if (transition === "tool") actions.setActiveTool(null);
      else actions.setCameraMode("trajectory");
      fireEvent.pointerMove(canvas, { ...mouse, clientX: 240 });
      expect(tick.callbacks.get(-1)).toBe(renderFrame);
      expect(canvas.hasPointerCapture(1)).toBe(false);
      expect(frame()).toEqual(authored);
    });
    fireEvent.pointerUp(canvas, { ...mouse, buttons: 0 });

    drag(canvas);
    expect(frame().orientation).not.toEqual(authored.orientation);
  },
);

it.each([{ ctrlKey: true }, { metaKey: true }])(
  "consumes the drag click when a modifier is added at release (%o)",
  (modifier) => {
    const { canvas, overlay, seek } = mountCamera(route, true);
    seek(2);
    const click = vi.fn();
    canvas.addEventListener("click", click);
    overlay.addEventListener("click", click);
    drag(canvas, {}, false);
    fireEvent.pointerUp(canvas, { ...mouse, ...modifier, buttons: 0 });
    fireEvent.click(overlay, { detail: 1, ...modifier });
    fireEvent.click(canvas, { detail: 0 }); // keyboard activation
    expect(click).toHaveBeenCalledTimes(2);
    fireEvent.click(canvas, { detail: 1, ...modifier });
    expect(click).toHaveBeenCalledTimes(2);

    // A real later down owns its own modifier click, not the previous drag.
    fireEvent.pointerDown(canvas, { ...mouse, ...modifier });
    fireEvent.pointerUp(canvas, { ...mouse, ...modifier, buttons: 0 });
    fireEvent.click(canvas, { detail: 1, ...modifier });
    expect(click).toHaveBeenCalledTimes(3);
  },
);

it.each([
  "modifier released",
  "capture lost",
  "tool changed",
  "mode exited",
] as const)(
  "preserves the drag's click provenance when %s before release",
  (interruption) => {
    const mounted = mountCamera(route, true);
    const { actions, canvas, seek } = mounted;
    seek(2);
    const click = vi.fn();
    canvas.addEventListener("click", click);
    drag(canvas, {}, false);
    // Return to the original coordinates: native/R3F click distance alone is
    // not proof that the contact never became a drag.
    if (interruption === "modifier released") {
      fireEvent.pointerMove(canvas, { ...mouse, ctrlKey: true });
      fireEvent.pointerMove(canvas, mouse);
    } else if (interruption === "capture lost") {
      canvas.releasePointerCapture(1);
      fireEvent(canvas, new PointerEvent("lostpointercapture", mouse));
    } else if (interruption === "tool changed") {
      act(() => actions.setActiveTool("comment"));
    } else {
      act(() => actions.setCameraMode("orbit"));
      mounted.update(route, false);
    }
    fireEvent.pointerUp(canvas, { ...mouse, buttons: 0 });
    fireEvent(
      canvas,
      new PointerEvent("click", {
        ...mouse,
        pointerId: 7,
        detail: 1,
        bubbles: true,
      }),
    );
    expect(click).toHaveBeenCalledTimes(1); // unrelated pointer
    fireEvent(
      canvas,
      new PointerEvent("click", { ...mouse, detail: 1, bubbles: true }),
    );
    expect(click).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(canvas, { ...mouse, ctrlKey: true });
    fireEvent.pointerUp(canvas, { ...mouse, ctrlKey: true, buttons: 0 });
    fireEvent.click(canvas, { detail: 1, ctrlKey: true });
    expect(click).toHaveBeenCalledTimes(2);
  },
);

it.each([1, 7])(
  "only clears a retired drag's click fence on a new down from its own pointer (%i)",
  (pointerId) => {
    const { canvas, overlay, seek } = mountCamera(route, true);
    seek(2);
    const click = vi.fn();
    canvas.addEventListener("click", click);
    drag(canvas, {}, false);
    canvas.releasePointerCapture(1);
    fireEvent(canvas, new PointerEvent("lostpointercapture", mouse));

    const nextTarget = pointerId === mouse.pointerId ? canvas : overlay;
    fireEvent.pointerDown(nextTarget, { ...mouse, pointerId, ctrlKey: true });
    fireEvent.pointerUp(canvas, { ...mouse, ctrlKey: true, buttons: 0 });
    fireEvent(
      canvas,
      new PointerEvent("click", {
        ...mouse,
        ctrlKey: true,
        detail: 1,
        bubbles: true,
      }),
    );
    expect(click).toHaveBeenCalledTimes(pointerId === mouse.pointerId ? 1 : 0);
  },
);

it("retires an active drag on lost capture, trajectory/renderer replacement and Camera View exit", () => {
  const mounted = mountCamera(route, true);
  const first = mounted.seek(2);
  drag(mounted.canvas, {}, false);
  expect(mounted.frame().orientation).not.toEqual(first.orientation);
  mounted.canvas.releasePointerCapture(1);
  fireEvent(mounted.canvas, new PointerEvent("lostpointercapture", mouse));
  expect(mounted.frame()).toEqual(first);

  drag(mounted.canvas, {}, false);
  const replaced = { ...route, project_id: "replacement-project", revision: 2 };
  mounted.update(replaced);
  expect(mounted.canvas.hasPointerCapture(1)).toBe(false);
  fireEvent.pointerMove(mounted.canvas, { ...mouse, clientX: 200 });
  expect(mounted.frame()).toEqual(first);

  drag(mounted.canvas, {}, false);
  const old = mounted.replaceRenderer(replaced);
  expect(old.hasPointerCapture(1)).toBe(false);
  drag(old);
  expect(mounted.frame()).toEqual(first);
  drag(mounted.canvas);
  const held = mounted.frame();
  expect(held.orientation).not.toEqual(first.orientation);
  mounted.events.emit("cameraWheelTravelAccepted", { canvas: old });
  expect(mounted.frame()).toEqual(held);
  mounted.update(replaced, false);
  drag(mounted.canvas);
  mounted.update(replaced);
  expect(mounted.frame()).toEqual(first);
});

it("leaves mouse input in the mobile Camera View unchanged", () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const { canvas, frame, seek } = mountCamera(route, true);
  const authored = seek(2);
  drag(canvas);
  expect(frame()).toEqual(authored);
});

it("responds only to the owner's accepted wheel seam and blends toward the current reverse sample", () => {
  const { actions, canvas, overlay, frame, seek, events } = mountCamera(
    nativeRoute,
    true,
  );
  const clock = getProjectClock(nativeRoute);
  const evaluation = createProjectTimeline(nativeRoute);
  vi.spyOn(performance, "now").mockReturnValue(0);
  seek(4);
  drag(canvas);
  const held = frame();
  // Neither raw input nor receipt for a different canvas owns the handoff.
  fireEvent.wheel(canvas, { deltaY: -10, ctrlKey: true });
  fireEvent.wheel(overlay, { deltaY: -10 });
  events.emit("cameraWheelTravelAccepted", {
    canvas: document.createElement("canvas"),
  });
  expect(frame()).toEqual(held);

  act(() => actions.setPlaybackFrame(clock.frameAt(3.5)));
  events.emit("cameraWheelTravelAccepted", { canvas });
  vi.mocked(performance.now).mockReturnValue(20);
  expect(frame()).toEqual({
    ...held,
    position: evaluation.poseAt(3.5)!.position.toArray(),
  });
  act(() => actions.setPlaybackFrame(clock.frameAt(3)));
  events.emit("cameraWheelTravelAccepted", { canvas });
  vi.mocked(performance.now).mockReturnValue(120);
  const target = evaluation.poseAt(3)!;
  const middle = frame();
  expect(
    new Quaternion(...middle.orientation).angleTo(
      new Quaternion(...held.orientation).slerp(target.quaternion, 0.5),
    ),
  ).toBeLessThan(1e-6);
  vi.mocked(performance.now).mockReturnValue(220);
  expect(frame().orientation).toEqual(target.quaternion.toArray());
});

it("keeps the looked-around heading while a modifier-owned desktop comment is composed", () => {
  const { actions, store, canvas, frame, seek } = mountCamera(route, true);
  const authored = seek(2);
  drag(canvas);
  const looked = frame();
  expect(looked.orientation).not.toEqual(authored.orientation);
  act(() =>
    actions.setActiveTool("comment", { commentPlacementModifier: "Control" }),
  );
  expect(frame()).toEqual(looked);
  const placementFrame = {
    elapsedSeconds: 2,
    playback: store.getState().playback,
  };
  const contact = actions.capturePausedCameraCommentContact(
    placementFrame,
    (frame) => frame === placementFrame,
  );
  act(() =>
    actions.selectDesktopComment(
      {
        kind: "surface",
        placementFrame,
        hit: { position: [1, 2, 3], normal: null, sceneObjectId: "model" },
      },
      { contact },
    ),
  );
  const draft = store.getState().desktopCommentDraft!;
  expect(draft).not.toBeNull();
  act(() => actions.setActiveTool(null));
  drag(canvas);
  expect(frame()).toEqual(looked);
  act(() => actions.closeDesktopComment(draft));
  drag(canvas);
  expect(frame().orientation).not.toEqual(looked.orientation);
});

it.each([route, nativeRoute])(
  "flies from the visible pose, holds seconds, and returns exactly before playing ($timeline.camera_progress)",
  async (trajectory) => {
    const { actions, canvas, store, frame, seek, present } = mountCamera(
      trajectory,
      true,
    );
    const clock = getProjectClock(trajectory);
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const authored = seek(2);
    present();
    drag(canvas);
    const looked = frame();
    const before = store.getState().playback;
    fireEvent.keyDown(window, { key: "w" });
    now.mockReturnValue(100);
    const moved = frame();
    const forward = new Vector3(0, 0, -0.2).applyQuaternion(
      new Quaternion(...looked.orientation),
    );
    expect(
      new Vector3(...moved.position).distanceTo(
        new Vector3(...looked.position).add(forward),
      ),
    ).toBeLessThan(1e-7);
    fireEvent.keyUp(window, { key: "w" });
    now.mockReturnValue(200);
    expect(frame()).toEqual(moved);
    // Mouse look remains available; A strafes in the new visual basis.
    drag(canvas);
    const rotated = frame();
    expect(rotated.orientation).not.toEqual(moved.orientation);
    fireEvent.keyDown(window, { key: "a" });
    now.mockReturnValue(300);
    const strafed = frame();
    expect(
      new Vector3(...strafed.position).distanceTo(
        new Vector3(...moved.position).add(
          new Vector3(-0.2, 0, 0).applyQuaternion(
            new Quaternion(...rotated.orientation),
          ),
        ),
      ),
    ).toBeLessThan(1e-7);
    fireEvent.blur(window);
    now.mockReturnValue(400);
    expect(frame()).toEqual(strafed);
    act(() => actions.setPlaybackFrame(clock.frameAt(3)));
    expect(
      actions.scrollTouchCamera(
        actions.getTouchScrollEpoch(),
        clock.frameAt(4),
      ),
    ).toBe(false);
    expect(store.getState().playback).toBe(before);

    act(() => actions.setPlaying(true));
    expect(store.getState().playback).toBe(before);
    expect(frame()).toEqual(strafed);
    now.mockReturnValue(575);
    const halfway = frame();
    expect(
      new Vector3(...halfway.position).distanceTo(
        new Vector3(...strafed.position).lerp(
          new Vector3(...authored.position),
          0.5,
        ),
      ),
    ).toBeLessThan(1e-7);
    expect(
      new Quaternion(...halfway.orientation).angleTo(
        new Quaternion(...strafed.orientation).slerp(
          new Quaternion(...authored.orientation),
          0.5,
        ),
      ),
    ).toBeLessThan(1e-6);
    expect(store.getState().playback).toBe(before);

    now.mockReturnValue(750);
    const settled = frame();
    expect(
      new Vector3(...settled.position).distanceTo(
        new Vector3(...authored.position),
      ),
    ).toBeLessThan(1e-7);
    expect(
      new Quaternion(...settled.orientation).angleTo(
        new Quaternion(...authored.orientation),
      ),
    ).toBeLessThan(1e-6);
    expect(store.getState().playback).toBe(before);
    // A completed interpolation is not a submitted frame.
    await act(async () => {});
    expect(store.getState().playback.playing).toBe(false);
    await act(async () => present(true));
    expect(store.getState().playback.playing).toBe(false);
    frame();
    await act(async () => present());
    expect(store.getState().playback.playing).toBe(true);
    expect(store.getState().playback.elapsed).toBe(2);
    act(() => actions.advancePlayback(0.1, clock.duration, clock.frameAt));
    expect(frame().position).toEqual(
      createProjectTimeline(trajectory).poseAt(2.1)!.position.toArray(),
    );
  },
);

it.each([
  "camera replaced before commit",
  "trajectory changed after the draw",
  "After changed before the draw",
  "different trajectory with the same pose",
  "source-less fallback",
  "a stale receipt followed by a newer draw of the wrong pose",
] as const)("keeps flight return paused for %s", async (reason) => {
  const { actions, canvas, store, frame, seek, present, camera } = mountCamera(
    nativeRoute,
    true,
  );
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const authored = seek(2);
  present();
  fireEvent.pointerMove(canvas, { ...mouse, buttons: 0 });
  fireEvent.keyDown(window, { code: "KeyW", key: "w" });
  now.mockReturnValue(100);
  expect(frame().position).not.toEqual(authored.position);
  const paused = store.getState().playback;
  act(() => actions.setPlaying(true));
  frame();
  now.mockReturnValue(500);
  expect(frame().position).toEqual(authored.position);
  let sourceCurrent = true;
  await act(async () => {
    if (reason === "camera replaced before commit")
      tick.camera = camera.clone();
    if (reason === "After changed before the draw") sourceCurrent = false;
    present(
      false,
      reason === "source-less fallback" ||
        reason === "a stale receipt followed by a newer draw of the wrong pose"
        ? null
        : {
            trajectory:
              reason === "different trajectory with the same pose"
                ? { ...nativeRoute }
                : nativeRoute,
            isCurrent: () => sourceCurrent,
          },
    );
    if (reason === "trajectory changed after the draw") sourceCurrent = false;
    if (reason === "a stale receipt followed by a newer draw of the wrong pose")
      present(true);
  });
  expect(store.getState().playback).toBe(paused);

  tick.camera = camera;
  frame();
  await act(async () => present());
  expect(store.getState().playback.playing).toBe(true);
  expect(store.getState().playback.elapsed).toBe(2);
});

it("ignores editable, modal, and competing-tool keys and retires held flight on mode exit", () => {
  const { actions, canvas, surface, frame, seek } = mountCamera(route, true);
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const authored = seek(2);
  fireEvent.pointerMove(canvas, { ...mouse, buttons: 0 });
  const input = document.createElement("textarea");
  surface.append(input);
  input.focus();
  fireEvent.keyDown(input, { key: "w" });
  now.mockReturnValue(100);
  expect(frame()).toEqual(authored);
  input.blur();
  const modal = document.createElement("div");
  modal.setAttribute("aria-modal", "true");
  surface.append(modal);
  fireEvent.keyDown(window, { key: "w" });
  now.mockReturnValue(200);
  expect(frame()).toEqual(authored);
  modal.remove();
  act(() =>
    actions.setActiveTool("comment", { commentPlacementModifier: "Control" }),
  );
  fireEvent.keyDown(window, { key: "w" });
  now.mockReturnValue(300);
  expect(frame()).toEqual(authored);
  act(() => actions.setActiveTool(null));
  fireEvent.keyDown(window, { key: "w" });
  now.mockReturnValue(400);
  expect(frame().position).not.toEqual(authored.position);
  input.focus();
  const held = frame();
  now.mockReturnValue(500);
  expect(frame()).toEqual(held);
  act(() => actions.setCameraMode("orbit"));
  expect(frame()).toEqual(authored);
  act(() => actions.setCameraMode("trajectory"));
  input.blur();
  now.mockReturnValue(600);
  expect(frame()).toEqual(authored);
  input.remove();
});

it.each([false, true])(
  "returns from a legacy wheel override to the authored target; one Play handles end-of-timeline restart (restart=%s)",
  async (restart) => {
    const { actions, canvas, store, frame, seek, present } = mountCamera(
      route,
      true,
    );
    const clock = getProjectClock(route);
    const time = restart ? clock.duration : 2;
    const targetTime = restart ? 0 : time;
    const target = createProjectTimeline(route).poseAt(targetTime)!;
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    seek(time);
    expect(
      actions.scrollTouchCamera(
        actions.getTouchScrollEpoch(),
        { elapsed: time, pathPosition: 0.25 },
        {
          projectId: route.project_id,
          revision: route.revision,
          progress: 0.25,
        },
      ),
    ).toBe(true);
    const manual = frame();
    expect(manual.position).not.toEqual(target.position.toArray());
    present();
    fireEvent.pointerMove(canvas, { ...mouse, buttons: 0 });
    fireEvent.keyDown(window, { code: "KeyW", key: "w" });
    now.mockReturnValue(100);
    const flown = frame();
    fireEvent.keyUp(window, { code: "KeyW", key: "∑", altKey: true });
    now.mockReturnValue(200);
    expect(frame()).toEqual(flown);
    act(() => actions.setPlaying(true, restart ? clock.frameAt(0) : undefined));
    expect(frame()).toEqual(flown);
    now.mockReturnValue(550);
    const final = frame();
    expect(final.position).toEqual(target.position.toArray());
    expect(
      new Quaternion(...final.orientation).angleTo(target.quaternion),
    ).toBeLessThan(1e-7);
    expect(store.getState().playback.elapsed).toBe(time);
    expect(store.getState().playback.playing).toBe(false);
    await act(async () => present());
    expect(store.getState().playback.playing).toBe(true);
    expect(store.getState().playback.elapsed).toBe(targetTime);
    expect(frame().position).toEqual(final.position);
  },
);

it("freezes an in-progress return under an opened comment and never starts the clock from its late frame", async () => {
  const {
    actions,
    canvas,
    store,
    frame,
    seek,
    present,
    createCommentPlacementFrame,
  } = mountCamera(nativeRoute, true);
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  seek(2);
  present();
  fireEvent.pointerMove(canvas, { ...mouse, buttons: 0 });
  fireEvent.keyDown(window, { code: "KeyW", key: "w" });
  now.mockReturnValue(100);
  frame();
  act(() => actions.setPlaying(true));
  frame();
  now.mockReturnValue(200);
  const halfway = frame();
  act(() =>
    actions.setActiveTool("comment", { commentPlacementModifier: "Control" }),
  );
  present();
  const placementFrame = createCommentPlacementFrame();
  expect(placementFrame?.elapsedSeconds).toBe(2);
  const contact = actions.capturePausedCameraCommentContact(
    placementFrame,
    (frame) => frame === placementFrame,
  );
  expect(contact).toBeDefined();
  act(() =>
    actions.selectDesktopComment(
      {
        kind: "surface",
        placementFrame,
        hit: { position: [0, 0, 0], normal: null, sceneObjectId: "box" },
      },
      { contact },
    ),
  );
  expect(store.getState().desktopCommentDraft).not.toBeNull();
  now.mockReturnValue(1000);
  expect(frame()).toEqual(halfway);
  await act(async () => present());
  expect(store.getState().playback.playing).toBe(false);
  expect(store.getState().playback.elapsed).toBe(2);
});
it("does not reset or restart a wheel-return merely by pressing and releasing the placement modifier", () => {
  const { actions, canvas, frame, seek, events } = mountCamera(route, true);
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  seek(2);
  drag(canvas);
  const looked = frame();
  act(() =>
    actions.scrollTouchCamera(actions.getTouchScrollEpoch(), {
      elapsed: 3,
      pathPosition: 0.5,
    }),
  );
  events.emit("cameraWheelTravelAccepted", { canvas });
  expect(frame().orientation).toEqual(looked.orientation);
  now.mockReturnValue(50);
  const midway = frame();
  act(() =>
    actions.setActiveTool("comment", { commentPlacementModifier: "Control" }),
  );
  act(() => actions.setActiveTool(null));
  now.mockReturnValue(200);
  const final = frame();
  expect(final.orientation).not.toEqual(midway.orientation);
  expect(final.orientation).toEqual(
    createProjectTimeline(route).poseAt(3)!.quaternion.toArray(),
  );
});
