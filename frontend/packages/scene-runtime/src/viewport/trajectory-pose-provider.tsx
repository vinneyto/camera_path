"use client";
import { useEditorStoreApi } from "@camera-path/store";
import type { CameraOrientation } from "@camera-path/types/project";
import {
  createProjectTimeline,
  type CompiledTrajectory,
} from "@camera-path/trajectory-math";
import { useFrame } from "@react-three/fiber";
import {
  createContext,
  useContext,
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
  pose: TrajectoryPose | null;
  localOrientation: CameraOrientation | null;
}
const Context = createContext<{
  pose: RefObject<TrajectoryPose | null>;
  drive: RefObject<TrajectoryCameraDrive | null>;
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
  useFrame(() => {
    const { pose: value, localOrientation } = timeline.cameraAt(
      store.getState().playback.elapsed,
    );
    pose.current = value
      ? {
          position: value.position.toArray(),
          orientation: value.quaternion.toArray(),
          up: value.up.toArray(),
        }
      : null;
    drive.current = { pose: pose.current, localOrientation };
  }, -2);
  return (
    <Context.Provider value={{ pose, drive }}>{children}</Context.Provider>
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
  return value.drive;
}
