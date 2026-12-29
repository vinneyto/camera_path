"use client";
import { useDisplayedTimeline } from "@camera-path/actions/use-displayed-timeline";

import { TrajectoryPlaybackLoop } from "./trajectory-playback-loop";
export function PlaybackLoop() {
  const { trajectory, availability } = useDisplayedTimeline();
  return (
    <TrajectoryPlaybackLoop
      trajectory={trajectory ?? null}
      availability={availability}
    />
  );
}
