// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { PerspectiveCamera, Quaternion, Vector3 } from "three";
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
  elapsed: 0,
  look: null as { yaw: number; pitch: number } | null,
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
vi.mock("@camera-path/store", () => ({
  useTouchCameraLook: () => tick.look,
  useEditorStoreApi: () => ({
    getState: () => ({ playback: { elapsed: tick.elapsed } }),
  }),
}));
afterEach(() => {
  cleanup();
  tick.look = null;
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

function mountCamera() {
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
    <TrajectoryPoseProvider trajectory={trajectory}>
      {active && <TrajectoryCameraControl />}
    </TrajectoryPoseProvider>
  );
  const mount = render(view(route, true));
  return {
    manual,
    pose,
    update: (trajectory: CompiledTrajectory, active = true) =>
      mount.rerender(view(trajectory, active)),
    seek: (elapsed: number) => {
      tick.elapsed = elapsed;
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
  const { seek, update } = mountCamera();
  const authoredPose = seek(2);
  tick.look = { yaw: 0, pitch: 0 };
  update(route);
  expect(
    new Quaternion(...seek(2).orientation).angleTo(
      new Quaternion(...authoredPose.orientation),
    ),
  ).toBeLessThan(1e-6);
  tick.look = { yaw: 0.4, pitch: -0.3 };
  update(route);
  const turnedPose = seek(4);
  expect(turnedPose.position).toEqual(authoredPose.position);
  expect(turnedPose.orientation).not.toEqual(authoredPose.orientation);
  tick.look = null;
  update(route);
  expect(seek(2)).toEqual(authoredPose);
});
