"use client";
import { useDeleteCameraOrientationKeyframeMutation } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useDisplayedTrajectory } from "@camera-path/api/resources";

import { TimelineLane } from "@camera-path/ui-kit/timeline/timeline-lane";
import { createOrientationTrack } from "./create-orientation-track";
export function CameraOrientationTimeline() {
  const { trajectory: compiled, readOnly, error } = useDisplayedTrajectory();
  const canEdit = useAuth().canEdit;
  const deletion = useDeleteCameraOrientationKeyframeMutation();

  const track = compiled
    ? createOrientationTrack({
        trajectory: compiled,
        deletingKeyframeId: deletion.isPending ? deletion.variables : undefined,
        onDeleteKeyframe: (id) => {
          if (
            !readOnly &&
            canEdit &&
            window.confirm("Delete this camera orientation keyframe?")
          )
            deletion.mutate(id);
        },
      })
    : null;
  const camera = compiled?.camera_track;
  const present =
    camera &&
    (camera.orientation_keyframes.length > 0 ||
      Object.values(camera.default_orientation).some((offset) => offset !== 0));
  return (
    <TimelineLane
      track={present ? track : null}
      error={(readOnly ? null : deletion.error) ?? error}
    />
  );
}
