"use client";
import { useEditorStoreApi } from "@camera-path/store";
import type { CameraOrientation } from "@camera-path/types/project";
import {
  createProjectTimeline,
  type CompiledTrajectory,
} from "@camera-path/trajectory-math";
import { useFrame } from "@react-three/fiber";
import type { Quaternion } from "three";
import {
  createContext,
  useContext,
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
  moving: { pose: TrajectoryPose; aimBasis: Quaternion } | null;
  localOrientation: CameraOrientation | null;
  nativeRotation?: Quaternion | null;
  fov?: number | null;
}
const Context = createContext<{
  pose: RefObject<TrajectoryPose | null>;
  drive: RefObject<TrajectoryCameraDrive | null>;
  basisScope: string | null;
} | null>(null);
export function TrajectoryPoseProvider({
  trajectory,
  children,
}: {
  trajectory: CompiledTrajectory | null;
  children: ReactNode;
}) {
  const store = useEditorStoreApi();
  const pose = useRef<TrajectoryPose | null>(null);
  const drive = useRef<TrajectoryCameraDrive | null>(null);
  const timeline = createProjectTimeline(trajectory);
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
  useFrame((state) => {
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
      moving:
        value && pose.current
          ? { pose: pose.current, aimBasis: value.aimBasis }
          : null,
      localOrientation,
      nativeRotation:
        value || !trajectory?.timeline?.camera_orientation
          ? null
          : timeline.nativeRotationAt(playback.elapsed, state.camera.position),
      fov,
    };
  }, -2);
  return (
    <Context.Provider value={{ pose, drive, basisScope }}>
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
  return { drive: value.drive, basisScope: value.basisScope };
}
