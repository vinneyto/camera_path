"use client";
import { usePreviewTrajectory } from "@camera-path/store/use-preview-trajectory";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { useCompiledTrajectoryResource } from "./use-compiled-trajectory-resource";

/** A display-only overlay. The underlying query always remains canonical. */
export function useDisplayedTrajectory() {
  const saved = useCompiledTrajectoryResource();
  const preview = usePreviewTrajectory();
  return {
    trajectory: preview ? (preview as CompiledTrajectory) : saved.data?.data,
    lidarTimeline: preview?.lidar_timeline,
    readOnly: preview !== undefined,
    error: preview ? null : saved.error,
  };
}
