"use client";
import { createContext, useContext } from "react";
import { usePreviewTrajectory } from "@camera-path/store/use-preview-trajectory";
import type { ProjectedCompiledTrajectory } from "@camera-path/types/api";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { useCompiledTrajectoryResource } from "./use-compiled-trajectory-resource";

// Only the viewport provides this value. Panels and dispatch guards continue
// to use the store's held display until the successor is acknowledged.
export const FrameTrajectoryContext = createContext<{
  trajectory:
    | (CompiledTrajectory & Pick<ProjectedCompiledTrajectory, "lidar_timeline">)
    | undefined;
  readOnly: boolean;
  error: Error | null;
} | null>(null);

/** A display-only overlay. The underlying query always remains canonical. */
export function useDisplayedTrajectory() {
  const frame = useContext(FrameTrajectoryContext);
  const saved = useCompiledTrajectoryResource();
  const preview = usePreviewTrajectory();
  if (frame) {
    // Sample LiDAR from the chosen draw, not from a different store overlay.
    return { ...frame, lidarTimeline: frame.trajectory?.lidar_timeline };
  }
  return {
    trajectory: preview ? (preview as CompiledTrajectory) : saved.data?.data,
    lidarTimeline: preview?.lidar_timeline,
    readOnly: preview !== undefined,
    error: preview ? null : saved.error,
  };
}
