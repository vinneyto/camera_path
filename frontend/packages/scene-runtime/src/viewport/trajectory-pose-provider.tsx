"use client";
import { useEditorStoreApi } from "@camera-path/store";
import type { PlaybackState } from "@camera-path/types/editor-state";
import type { CameraOrientation } from "@camera-path/types/project";
import {
  createProjectTimeline,
  type CompiledTrajectory,
} from "@camera-path/trajectory-math";
import { useFrame, useThree } from "@react-three/fiber";
import type { Quaternion, Vector3 } from "three";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
export interface TrajectoryPose {
  position: [number, number, number];
  orientation: [number, number, number, number];
  up: [number, number, number];
}
interface TrajectoryCameraDrive {
  elapsed: number;
  moving: { pose: TrajectoryPose; aimBasis: Quaternion } | null;
  localOrientation: CameraOrientation | null;
  nativeRotationAt?: (position: Vector3) => Quaternion | null;
  fov?: number | null;
}
interface TrajectoryCameraInput {
  isAllowed: () => boolean;
  canStartLook: () => boolean;
  canStartFlight: () => boolean;
  hasDesktopCommentDraft: () => boolean;
  hasOpenComment: () => boolean;
  observe: (
    listener: (
      next: PlaybackState,
      previous: PlaybackState,
      allowed: boolean,
    ) => void,
  ) => () => void;
}
const Context = createContext<{
  pose: RefObject<TrajectoryPose | null>;
  drive: RefObject<TrajectoryCameraDrive | null>;
  basisScope: string | null;
  trajectoryScope: CompiledTrajectory | null;
  cameraInput: TrajectoryCameraInput;
} | null>(null);
export function TrajectoryPoseProvider({
  trajectory,
  children,
}: {
  trajectory: CompiledTrajectory | null;
  children: ReactNode;
}) {
  const store = useEditorStoreApi();
  const invalidate = useThree((state) => state.invalidate);
  const pose = useRef<TrajectoryPose | null>(null);
  const drive = useRef<TrajectoryCameraDrive | null>(null);
  // Compile once per immutable displayed trajectory, not on incidental React updates.
  const timeline = useMemo(
    () => createProjectTimeline(trajectory),
    [trajectory],
  );
  // Keep the native contact subscription stable. A competing tool or mode
  // can take over and release ownership before React commits either state.
  const cameraInput = useMemo<TrajectoryCameraInput>(() => {
    const admitsLook = (state: ReturnType<typeof store.getState>) =>
      state.camera.cameraMode === "trajectory" &&
      (state.tool.activeTool === null ||
        (state.tool.activeTool === "comment" &&
          !!state.tool.commentPlacementModifier)) &&
      !state.sceneReview &&
      !state.touchCameraLook;
    const canStartLook = (state: ReturnType<typeof store.getState>) =>
      admitsLook(state) &&
      state.tool.activeTool === null &&
      !state.desktopCommentDraft;
    const canStartFlight = (state: ReturnType<typeof store.getState>) =>
      canStartLook(state) &&
      !state.mobilePointSelection &&
      state.sceneInteraction.selectedTarget?.kind !== "comment";
    return {
      canStartFlight: () => canStartFlight(store.getState()),
      hasDesktopCommentDraft: () => !!store.getState().desktopCommentDraft,
      hasOpenComment: () => {
        const state = store.getState();
        return (
          !!state.desktopCommentDraft ||
          state.sceneInteraction.selectedTarget?.kind === "comment"
        );
      },
      isAllowed: () => admitsLook(store.getState()),
      canStartLook: () => canStartLook(store.getState()),
      observe(listener) {
        const current = store.getState();
        listener(current.playback, current.playback, admitsLook(current));
        return store.subscribe((state, previous) => {
          const allowed = admitsLook(state);
          if (
            state.playback !== previous.playback ||
            allowed !== admitsLook(previous) ||
            canStartLook(state) !== canStartLook(previous) ||
            canStartFlight(state) !== canStartFlight(previous) ||
            state.desktopCommentDraft !== previous.desktopCommentDraft ||
            state.sceneInteraction.selectedTarget?.kind !==
              previous.sceneInteraction.selectedTarget?.kind
          )
            listener(state.playback, previous.playback, allowed);
        });
      },
    };
  }, [store]);
  // The aggregate revision changes on seconds-key/progress edits too. Keep the
  // held basis only while the displayed project's route and resolved aim match.
  const basisScope = useMemo(
    () =>
      trajectory
        ? JSON.stringify([
            trajectory.project_id,
            trajectory.position_segments,
            trajectory.arc_length_table,
            trajectory.total_length,
            trajectory.camera_track.world_up,
            trajectory.camera_track.default_aim,
            trajectory.camera_track.keyframes,
          ])
        : null,
    [trajectory],
  );
  // The requested cursor no longer reconciles scene components. Its owning
  // Canvas must still draw in demand mode. R3F coalesces multiple invalidations
  // before the frame; the sampler below always reads the latest committed state.
  useEffect(() => {
    const unsubscribe = store.subscribe((next, previous) => {
      const a = next.playback;
      const b = previous.playback;
      if (
        a.elapsed !== b.elapsed ||
        a.pathPosition !== b.pathPosition ||
        a.playing !== b.playing ||
        a.touchRoute !== b.touchRoute ||
        next.camera.cameraMode !== previous.camera.cameraMode
      )
        invalidate();
    });
    // Cover a new displayed trajectory and any cursor write before subscription.
    invalidate();
    return unsubscribe;
  }, [store, invalidate, timeline]);
  useFrame(() => {
    const { camera, playback } = store.getState();
    const {
      pose: value,
      localOrientation,
      fov,
    } = timeline.cameraAt(
      playback.elapsed,
      camera.cameraMode === "trajectory" ? playback.touchRoute : undefined,
    );
    pose.current = value
      ? {
          position: value.position.toArray(),
          orientation: value.quaternion.toArray(),
          up: value.up.toArray(),
        }
      : null;
    drive.current = {
      elapsed: playback.elapsed,
      moving:
        value && pose.current
          ? { pose: pose.current, aimBasis: value.aimBasis }
          : null,
      localOrientation,
      nativeRotationAt:
        value || !trajectory?.timeline?.camera_orientation
          ? undefined
          : (position) => timeline.nativeRotationAt(playback.elapsed, position),
      fov,
    };
  }, -2);
  return (
    <Context.Provider
      value={{
        pose,
        drive,
        basisScope,
        trajectoryScope: trajectory,
        cameraInput,
      }}
    >
      {children}
    </Context.Provider>
  );
}
export function useTrajectoryPose() {
  const value = useContext(Context);
  if (!value) throw new Error("TrajectoryPoseProvider is required");
  return value.pose;
}
export function useTrajectoryCameraDrive() {
  const value = useContext(Context);
  if (!value) throw new Error("TrajectoryPoseProvider is required");
  return {
    drive: value.drive,
    basisScope: value.basisScope,
    trajectoryScope: value.trajectoryScope,
    cameraInput: value.cameraInput,
  };
}
