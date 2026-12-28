"use client";
import { useDeleteCameraKeyframeMutation } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import {
  useDisplayedTrajectory,
  useScenePoints,
} from "@camera-path/api/resources";

import { TimelineLane } from "@camera-path/ui-kit/timeline/timeline-lane";
import { createAimTrack } from "./create-aim-track";
export function CameraAimTimeline() {
  const { trajectory: compiled, readOnly, error } = useDisplayedTrajectory();
  const canEdit = useAuth().canEdit;
  const deletion = useDeleteCameraKeyframeMutation();
  const points = useScenePoints();

  const track = compiled
    ? createAimTrack({
        project: {
          scene_points: Object.fromEntries(
            (points.data?.data ?? []).map((p) => [p.id, p]),
          ),
        },
        trajectory: compiled,
        deletingKeyframeId: deletion.isPending ? deletion.variables : undefined,
        onDeleteKeyframe: (id) => {
          if (
            !readOnly &&
            canEdit &&
            window.confirm("Delete this camera aim keyframe?")
          )
            deletion.mutate(id);
        },
      })
    : null;
  const camera = compiled?.camera_track;
  const present =
    camera &&
    (camera.keyframes.length > 0 ||
      camera.default_aim.kind === "look_at_point" ||
      camera.default_aim.direction === "backward" ||
      camera.world_up.some((value, index) => value !== [0, 1, 0][index]));
  return (
    <TimelineLane
      track={present ? track : null}
      error={(readOnly ? null : deletion.error) ?? error}
    />
  );
}
