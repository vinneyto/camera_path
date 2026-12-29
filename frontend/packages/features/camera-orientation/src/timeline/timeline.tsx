"use client";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { getTimelineTrackPresence } from "@camera-path/trajectory-math";
import { TimelineLane } from "@camera-path/ui-kit/timeline/timeline-lane";
import { createOrientationTrack } from "./create-orientation-track";

export function CameraOrientationTimeline() {
  const { trajectory, error } = useDisplayedTrajectory();
  const track =
    trajectory && getTimelineTrackPresence(trajectory).orientation
      ? createOrientationTrack({
          trajectory,
        })
      : null;
  return <TimelineLane track={track} error={error} />;
}
