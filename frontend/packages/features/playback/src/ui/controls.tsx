"use client";
import { useDisplayedTimeline } from "@camera-path/actions/use-displayed-timeline";
import { Button } from "@camera-path/ui-kit";
import { TimelinePanelDisclosure } from "@camera-path/ui-kit/timeline/timeline-panel-disclosure";
import { Pause } from "lucide-react";
import { useContext } from "react";
import { useTrajectoryPlayback } from "../model/use-trajectory-playback";
import { PlaybackControls as PlaybackControlsView } from "./playback-controls";
import { PlaybackTimelineTracks } from "./playback-timeline-tracks";
export function PlaybackControls() {
  const { trajectory, availability, keyframe, readOnly, tracks } =
    useDisplayedTimeline();
  const disclosure = useContext(TimelinePanelDisclosure);
  const expanded = disclosure?.expanded ?? false;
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
        duration={playback.duration}
        elapsed={playback.elapsed}
        expanded={expanded}
        playing={playback.playing}
        onSeek={playback.seek}
        onToggle={playback.toggle}
        onToggleExpanded={disclosure?.toggle}
      />
      {expanded && trajectory && (
        <PlaybackTimelineTracks
          trajectory={trajectory}
          implicitProgress={tracks.legacyCameraProgress}
          elapsed={playback.elapsed}
          onSeek={playback.seek}
          readOnly={readOnly}
        >
          {(keyframe || tracks.hasLegacyLanes) && disclosure?.legacyTracks}
        </PlaybackTimelineTracks>
      )}
    </>
  );
}
