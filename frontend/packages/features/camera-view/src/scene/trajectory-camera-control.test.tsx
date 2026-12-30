// @vitest-environment happy-dom
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import { act, cleanup, render } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { Euler, PerspectiveCamera, Quaternion, Vector3 } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { TrajectoryPoseProvider } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import {
  createProjectTimeline,
  type CompiledTrajectory,
} from "@camera-path/trajectory-math";
import { applyCameraOrientation } from "@camera-path/trajectory-math/lib/apply-camera-orientation";
import { legacyFixture } from "@camera-path/trajectory-math/lib/project-timeline-legacy-fixture";
import { TrajectoryCameraControl } from "./trajectory-camera-control";

const tick = vi.hoisted(() => ({
  camera: null as PerspectiveCamera | null,
  callbacks: new Map<number, () => void>(),
}));
vi.mock("@react-three/fiber", () => ({
  useThree: (
    select: (state: { camera: PerspectiveCamera | null }) => unknown,
  ) => select({ camera: tick.camera }),
  useFrame: (frame: () => void, priority: number) => {
    useLayoutEffect(() => {
      tick.callbacks.set(priority, frame);
      return () => {
        tick.callbacks.delete(priority);
      };
    }, [frame, priority]);
  },
}));
afterEach(cleanup);

const offsets = { yaw_deg: 30, pitch_deg: 19, roll_deg: -13 };
const later = { yaw_deg: 60, pitch_deg: -16, roll_deg: 8 };
const authored = {
  kind: "camera_orientation",
  keys: [
    { id: "same-offset", time_seconds: 2, orientation: offsets },
    { id: "later-offset", time_seconds: 5, orientation: later },
  ],
} as const;

function mountCamera() {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  actions.setCameraMode("trajectory");
  const camera = new PerspectiveCamera();
  camera.position.set(1, 2, 7);
  camera.lookAt(1, 4, 0);
  tick.camera = camera;
  const pose = () => ({
    position: camera.position.toArray(),
    orientation: camera.quaternion.toArray(),
    up: camera.up.toArray(),
  });
  const manual = pose();
  const view = (trajectory: CompiledTrajectory, active: boolean) => (
    <EditorStoreProvider store={store}>
      <EditorActionsProvider actions={actions}>
        <TrajectoryPoseProvider trajectory={trajectory}>
          {active && <TrajectoryCameraControl />}
        </TrajectoryPoseProvider>
      </EditorActionsProvider>
    </EditorStoreProvider>
  );
  const mount = render(view(route, true));
  return {
    actions,
    store,
    manual,
    pose,
    update: (trajectory: CompiledTrajectory, active = true) =>
      mount.rerender(view(trajectory, active)),
    seek: (elapsed: number) => {
      store.setState((state) => ({ playback: { ...state.playback, elapsed } }));
      tick.callbacks.get(-2)?.();
      tick.callbacks.get(-1)?.();
      return pose();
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
