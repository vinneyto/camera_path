"use client";
import { useState } from "react";
import { Slot } from "@camera-path/slots";

import { useSeekPlayback } from "@camera-path/actions";
import { useDisplayedTimeline } from "@camera-path/actions/use-displayed-timeline";
import { usePlaybackState } from "@camera-path/store";
import { TimelinePanelDisclosure } from "@camera-path/ui-kit/timeline/timeline-panel-disclosure";
import { TimelineStack } from "@camera-path/ui-kit/timeline/timeline-stack";

export function TrajectoryPanelSlot() {
  const [expanded, setExpanded] = useState(false);
  const { trajectory, keyframe, readOnly, tracks } = useDisplayedTimeline();
  const playback = usePlaybackState();
  const seek = useSeekPlayback();
  const route = trajectory?.position_segments.length ? trajectory : undefined;
  const showLegacyLanes = !!keyframe || tracks.hasLegacyLanes;
  return (
    <div className="overflow-hidden rounded-lg border bg-background/90 shadow-lg backdrop-blur-md">
      <TimelinePanelDisclosure.Provider
        value={{ expanded, toggle: () => setExpanded((open) => !open) }}
      >
        <Slot name="timeline.controls" />
      </TimelinePanelDisclosure.Provider>
      {expanded && (showLegacyLanes || (route && readOnly)) && (
        <section className="border-t bg-muted/35 p-2">
          <div className="flex items-center gap-2 px-0.5">
            <h2 className="text-xs font-semibold">
              {route ? "Trajectory controls" : "Tracks"}
            </h2>
            {route && (
              <span className="text-[10px] text-muted-foreground">
                {route.total_length.toFixed(2)} m
              </span>
            )}
            {readOnly && (
              <span className="text-[10px] text-muted-foreground">
                Read-only comparison
              </span>
            )}
          </div>
          {showLegacyLanes && (
            <div className="mt-1.5 overflow-hidden rounded-md border bg-card">
              <TimelineStack
                pathPosition={playback.pathPosition}
                onScrub={(position) => void seek(position)}
              >
                <Slot name="timeline.tracks" />
              </TimelineStack>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
