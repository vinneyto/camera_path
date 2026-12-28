"use client";
import { useDisplayedTrajectory } from "@camera-path/api/resources";

import { TrajectoryPlaybackLoop } from "./trajectory-playback-loop";
export function PlaybackLoop() {
  const { trajectory } = useDisplayedTrajectory();
  return <TrajectoryPlaybackLoop trajectory={trajectory ?? null} />;
}
