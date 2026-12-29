"use client";

import { useDisplayedLidarTimeline } from "@camera-path/api/resources/use-displayed-lidar-timeline";
import { getTimelineTrackPresence } from "@camera-path/trajectory-math";

export type TimelineAvailability = "present" | "absent" | "pending";

/** Shared by playback and its panel, outside the provisional canvas frame. */
export function useDisplayedTimeline() {
  const { trajectory, keyframe, readOnly, lidarTimelineConfirmed } =
    useDisplayedLidarTimeline();
  const tracks = getTimelineTrackPresence(trajectory);
  const availability: TimelineAvailability =
    trajectory && (tracks.hasTracks || keyframe)
      ? "present"
      : trajectory && lidarTimelineConfirmed
        ? "absent"
        : "pending";
  return {
    trajectory,
    keyframe,
    readOnly,
    tracks,
    availability,
  };
}
