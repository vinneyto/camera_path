"use client";
import { useDisplayedLidarTimeline } from "@camera-path/api/resources/use-displayed-lidar-timeline";
import { TimelineLane } from "@camera-path/ui-kit/timeline/timeline-lane";
import { createLidarTrack } from "./create-lidar-track";

export function LidarTimeline() {
  const { keyframe, error } = useDisplayedLidarTimeline();
  return (
    <TimelineLane
      track={keyframe ? createLidarTrack(keyframe) : null}
      error={error}
    />
  );
}
