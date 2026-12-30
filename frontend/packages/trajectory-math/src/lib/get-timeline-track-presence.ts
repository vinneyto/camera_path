import type { CompiledTrajectory } from "@camera-path/types/trajectory";

/** Track presence is distinct from whether a track contributes to a frame. */
export function getTimelineTrackPresence(trajectory?: CompiledTrajectory) {
  const camera = trajectory?.camera_track;
  const motion = trajectory?.motion_profile;
  const clock = trajectory?.timeline;
  const progress = clock?.camera_progress;
  const authoredProgress = progress != null && progress !== "legacy";
  const authoredAim = !!clock?.aim && clock.aim !== "legacy";
  const authoredOrientation =
    !!clock?.orientation && clock.orientation !== "legacy";
  const authoredFocus =
    !!clock?.depth_of_field && clock.depth_of_field !== "legacy";
  const authoredVisibility = (clock?.visibility_tracks?.length ?? 0) > 0;
  // Only the legacy selection derives a virtual camera-motion track from a
  // playable route. An explicit null never inherits motion from the geometry.
  const legacyCameraProgress =
    (progress === undefined || progress === "legacy") &&
    (trajectory?.total_length ?? 0) > 0;
  const speed =
    !!motion && (motion.keyframes.length > 0 || motion.default_speed !== 1);
  const aim =
    !authoredAim &&
    !!camera &&
    (camera.keyframes.length > 0 ||
      camera.default_aim.kind === "look_at_point" ||
      camera.default_aim.direction === "backward" ||
      camera.world_up.some((value, index) => value !== [0, 1, 0][index]));
  const orientation =
    !authoredOrientation &&
    !!camera &&
    (camera.orientation_keyframes.length > 0 ||
      Object.values(camera.default_orientation).some((offset) => offset !== 0));
  const focus = !authoredFocus && !!camera?.depth_of_field_keyframes.length;
  const hasLegacyLanes = speed || aim || orientation || focus;
  return {
    legacyCameraProgress,
    speed,
    aim,
    orientation,
    focus,
    hasLegacyLanes,
    hasTracks:
      !!clock?.camera_position ||
      !!clock?.camera_orientation ||
      !!clock?.camera_fov ||
      legacyCameraProgress ||
      authoredProgress ||
      authoredAim ||
      authoredOrientation ||
      authoredFocus ||
      authoredVisibility ||
      !!clock?.fade_in_tracks?.length ||
      !!clock?.drop_in_tracks?.length ||
      !!clock?.explode_tracks?.length ||
      !!clock?.fade_out_tracks?.length ||
      hasLegacyLanes,
  };
}
