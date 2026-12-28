"use client";
import { useDisplayedTrajectory } from "./use-displayed-trajectory";
import { useLidarTimelineResource } from "./use-lidar-timeline-resource";

/** A projected timeline with no presence entry overrides a saved LiDAR track. */
export function useDisplayedLidarTimeline() {
  const saved = useLidarTimelineResource();
  const { trajectory, lidarTimeline, readOnly } = useDisplayedTrajectory();
  return {
    keyframe: (lidarTimeline ?? saved.data?.data)?.lidar_keyframe,
    trajectory,
    readOnly,
    error: lidarTimeline ? null : saved.error,
  };
}
