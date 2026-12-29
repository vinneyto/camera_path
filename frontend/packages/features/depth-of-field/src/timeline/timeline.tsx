"use client";
import {
  useDisplayedTrajectory,
  useScenePoints,
} from "@camera-path/api/resources";
import { getTimelineTrackPresence } from "@camera-path/trajectory-math";
import { TimelineLane } from "@camera-path/ui-kit/timeline/timeline-lane";
import { createDepthOfFieldTrack } from "./create-depth-of-field-track";

export function DepthOfFieldTimeline() {
  const { trajectory, error } = useDisplayedTrajectory();
  const points = useScenePoints();
  const track =
    trajectory && getTimelineTrackPresence(trajectory).focus
      ? createDepthOfFieldTrack({
          project: {
            scene_points: Object.fromEntries(
              (points.data?.data ?? []).map((p) => [p.id, p]),
            ),
          },
          trajectory,
        })
      : null;
  return <TimelineLane track={track} error={error} />;
}
