"use client";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { usePlaybackState } from "@camera-path/store";
import { getTimelineTrackPresence } from "@camera-path/trajectory-math";
import { LegacyTimelinePlayback } from "@camera-path/ui-kit/timeline/legacy-timeline-playback";
import { TimelineLane } from "@camera-path/ui-kit/timeline/timeline-lane";
import { useContext } from "react";
import { SpeedGraph } from "../ui/speed-graph";

export function SpeedTimeline() {
  const { trajectory, error } = useDisplayedTrajectory();
  const { pathPosition } = usePlaybackState();
  const playback = useContext(LegacyTimelinePlayback);
  const profile = getTimelineTrackPresence(trajectory).speed
    ? trajectory?.motion_profile
    : undefined;
  if (playback) {
    return (
      <TimelineLane
        error={error}
        track={
          profile
            ? {
                id: "speed",
                title: "Speed",
                color: "var(--chart-speed)",
                height: 24,
                lineY: 12,
                emptyState: null,
                summary: profile.keyframes.length
                  ? `${profile.keyframes.length} ${profile.keyframes.length === 1 ? "key" : "keys"}`
                  : `${profile.default_speed.toFixed(2)} m/s`,
                keyframes: profile.keyframes.map((key) => ({
                  ariaLabel: `Speed ${key.speed.toFixed(2)} m/s at ${Math.round(key.path_position * 100)}%`,
                  id: key.id,
                  pathPosition: key.path_position,
                  tooltip: `${key.speed.toFixed(2)} m/s`,
                })),
                renderMarker: () => (
                  <span className="absolute inset-[5px] rounded-full border-2 border-[var(--chart-speed)] bg-card shadow-sm" />
                ),
              }
            : null
        }
      />
    );
  }
  return (
    <>
      {trajectory && profile && (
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
