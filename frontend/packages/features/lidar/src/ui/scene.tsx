"use client";
import {
  useDisplayedTrajectory,
  useLidarTimelineResource,
} from "@camera-path/api/resources";

import { LidarCloud } from "./lidar-cloud";
export function LidarScene() {
  const { trajectory } = useDisplayedTrajectory();
  const timeline = useLidarTimelineResource();
  const keyframe = timeline.data?.data.lidar_keyframe;
  return keyframe && trajectory?.position_segments.length ? (
    <LidarCloud settings={keyframe} />
  ) : null;
}
