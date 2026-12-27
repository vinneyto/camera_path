"use client";
import { useDeleteSpeedKeyframeMutation } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { usePlaybackState } from "@camera-path/store";

import { SpeedGraph } from "../ui/speed-graph";
export function SpeedTimeline() {
  const { trajectory, readOnly, error } = useDisplayedTrajectory();
  const playback = usePlaybackState();
  const canEdit = useAuth().canEdit;
  const deletion = useDeleteSpeedKeyframeMutation();
  return (
    <>
      {trajectory &&
        (trajectory.motion_profile.keyframes.length > 0 ||
          trajectory.motion_profile.default_speed !== 1) && (
          <SpeedGraph
            trajectory={trajectory}
            pathPosition={playback.pathPosition}
            deletingKeyframeId={
              deletion.isPending ? deletion.variables : undefined
            }
            onDeleteKeyframe={
              !readOnly
                ? (id) => {
                    if (
                      canEdit &&
                      window.confirm("Delete this speed keyframe?")
                    )
                      deletion.mutate(id);
                  }
                : undefined
            }
          />
        )}
      {((readOnly ? null : deletion.error) ?? error) && (
        <p role="alert" className="text-xs text-destructive">
          {((readOnly ? null : deletion.error) ?? error)?.message}
        </p>
      )}
    </>
  );
}
