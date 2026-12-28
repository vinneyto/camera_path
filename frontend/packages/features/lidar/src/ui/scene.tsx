"use client";
import { useDisplayedLidarTimeline } from "@camera-path/api/resources/use-displayed-lidar-timeline";

import { LidarCloud } from "./lidar-cloud";
export function LidarScene() {
  const { keyframe, trajectory } = useDisplayedLidarTimeline();
  return keyframe && trajectory?.position_segments.length ? (
    <LidarCloud settings={keyframe} />
  ) : null;
}
