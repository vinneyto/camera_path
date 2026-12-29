"use client";
import { useEditorActions } from "@camera-path/actions";
import { useDisplayedTimeline } from "@camera-path/actions/use-displayed-timeline";
import { useTrajectorySelection } from "@camera-path/store";

import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
import { Button } from "@camera-path/ui-kit";
import { Pause } from "lucide-react";
import { useTrajectoryPlayback } from "../model/use-trajectory-playback";
import { PlaybackControls as PlaybackControlsView } from "./playback-controls";
import { SecondsTimelineTracks } from "./seconds-timeline-tracks";
export function PlaybackControls() {
  const { trajectory, availability } = useDisplayedTimeline();
  const expanded = useTrajectorySelection();
  const select = useEditorActions().selectObject;
  const playback = useTrajectoryPlayback(trajectory ?? null, availability);
  if (availability === "pending" && playback.playing) {
    return (
      <Button
        aria-label="Pause"
        className="pointer-events-auto shadow-lg"
        onClick={playback.pause}
        size="icon"
        variant="outline"
      >
        <Pause className="size-3.5" />
      </Button>
    );
  }
  if (availability !== "present") return null;
  return (
    <>
      <PlaybackControlsView
        collapsed={!expanded}
        onExpand={
          expanded || !trajectory?.position_segments.length
            ? undefined
            : () => void select({ id: trajectoryObjectId })
        }
        duration={playback.duration}
        embedded
        elapsed={playback.elapsed}
        playing={playback.playing}
        onSeek={playback.seek}
        onToggle={playback.toggle}
      />
      {trajectory?.timeline && (
        <SecondsTimelineTracks
          timeline={trajectory.timeline}
          onSeek={playback.seek}
        />
      )}
    </>
  );
}
