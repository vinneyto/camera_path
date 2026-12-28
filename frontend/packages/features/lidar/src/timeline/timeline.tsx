"use client";
import { useSetLidarTimelineMutation } from "@camera-path/actions";
import { useDisplayedLidarTimeline } from "@camera-path/api/resources/use-displayed-lidar-timeline";

import { TimelineLane } from "@camera-path/ui-kit/timeline/timeline-lane";
import { createLidarTrack } from "./create-lidar-track";
export function LidarTimeline() {
  const { keyframe, readOnly, error } = useDisplayedLidarTimeline();
  const mutation = useSetLidarTimelineMutation();
  return (
    <TimelineLane
      track={
        keyframe
          ? createLidarTrack(keyframe, () => {
              if (!readOnly) mutation.mutate(null);
            })
          : null
      }
      error={(readOnly ? null : mutation.error) ?? error}
    />
  );
}
