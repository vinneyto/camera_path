"use client";
import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useProjectTimelineCapability } from "@camera-path/api/project/use-project-timeline-capability";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { useTrajectorySelection } from "@camera-path/store";

import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
import { useTrajectoryPlayback } from "../model/use-trajectory-playback";
import { PlaybackControls as PlaybackControlsView } from "./playback-controls";
import { ProjectTimelineEditor } from "./project-timeline-editor";
import { VisibilityTrackAuthoring } from "./visibility-track-authoring";
export function PlaybackControls() {
  const { trajectory, readOnly } = useDisplayedTrajectory();
  const { canEdit } = useAuth();
  const canAuthor = useProjectTimelineCapability(
    canEdit && !readOnly && !!trajectory,
  );
  const expanded = useTrajectorySelection();
  const select = useEditorActions().selectObject;
  const playback = useTrajectoryPlayback(trajectory ?? null);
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
      {canAuthor && trajectory && (
        <ProjectTimelineEditor
          trajectory={trajectory}
          duration={playback.duration}
          onSeek={playback.seek}
        />
      )}
      {canEdit && !readOnly && <VisibilityTrackAuthoring />}
    </>
  );
}
