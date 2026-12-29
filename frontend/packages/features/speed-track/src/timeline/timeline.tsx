"use client";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { usePlaybackState } from "@camera-path/store";
import { getTimelineTrackPresence } from "@camera-path/trajectory-math";
import { SpeedGraph } from "../ui/speed-graph";

export function SpeedTimeline() {
  const { trajectory, error } = useDisplayedTrajectory();
  const { pathPosition } = usePlaybackState();
  return (
    <>
      {trajectory && getTimelineTrackPresence(trajectory).speed && (
        <SpeedGraph trajectory={trajectory} pathPosition={pathPosition} />
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error.message}
        </p>
      )}
    </>
  );
}
