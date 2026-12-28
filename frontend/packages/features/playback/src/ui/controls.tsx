"use client";
import { useEditorActions } from "@camera-path/actions";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { useTrajectorySelection } from "@camera-path/store";

import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
import { useTrajectoryPlayback } from "../model/use-trajectory-playback";
import { PlaybackControls as PlaybackControlsView } from "./playback-controls";
export function PlaybackControls() {
  const { trajectory } = useDisplayedTrajectory();
  const expanded = useTrajectorySelection();
  const select = useEditorActions().selectObject;
  const playback = useTrajectoryPlayback(trajectory ?? null);
  return (
    <PlaybackControlsView
      collapsed={!expanded}
      onExpand={
        expanded ? undefined : () => void select({ id: trajectoryObjectId })
      }
      duration={playback.duration}
      embedded
      elapsed={playback.elapsed}
      pathPosition={playback.pathPosition}
      playing={playback.playing}
      onSeek={playback.seek}
      onToggle={playback.toggle}
    />
  );
}
