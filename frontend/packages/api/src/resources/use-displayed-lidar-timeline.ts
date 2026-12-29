"use client";
import { useDisplayedTrajectory } from "./use-displayed-trajectory";
import { useLidarTimelineResource } from "./use-lidar-timeline-resource";

/** A projected timeline with no presence entry overrides a saved LiDAR track. */
export function useDisplayedLidarTimeline() {
  const saved = useLidarTimelineResource();
  const { trajectory, lidarTimeline, readOnly, error } =
    useDisplayedTrajectory();
  const inScope =
    trajectory?.project_id === saved.projectId &&
    Number.isSafeInteger(trajectory?.revision);
  const projected = inScope ? lidarTimeline : undefined;
  // Both presence and absence must be qualified by the selected presentation.
  const timeline =
    projected ??
    (inScope &&
    !error &&
    saved.data?.headers.get("ETag") === `"${trajectory?.revision}"`
      ? saved.data.data
      : undefined);
  return {
    keyframe: timeline?.lidar_keyframe,
    lidarTimelineConfirmed: timeline != null,
    trajectory,
    readOnly,
    error: projected ? null : saved.error,
  };
}
