import { Quaternion, Vector3 } from "three";
import type { CompiledSecondsDepthOfFieldKeyframe } from "@camera-path/types/api";
import type { TouchCameraRouteProgress } from "@camera-path/types/editor-state";
import type { CameraOrientation } from "@camera-path/types/project";
import type {
  CompiledTrajectory,
  ResolvedDepthOfFieldFocus,
} from "@camera-path/types/trajectory";
import { evaluateCameraOrientation } from "./evaluate-camera-orientation";
import { evaluateDepthOfFieldKeyframe } from "./evaluate-depth-of-field-keyframe";
import { evaluateSpeed } from "./evaluate-speed";
import { evaluateTrajectoryCameraPose } from "./evaluate-trajectory-camera-pose";
import { createSecondsAimSampler } from "./create-seconds-aim-sampler";
import { getProjectClock } from "./get-project-clock";
import { sampleNativePosition } from "./sample-native-position";
import { sampleNativeOrientation } from "./sample-native-orientation";
import { sampleSecondsTrack } from "./sample-seconds-track";

function blendOrientation(
  left: CameraOrientation,
  right: CameraOrientation,
  weight: number,
): CameraOrientation {
  return {
    yaw_deg: left.yaw_deg + (right.yaw_deg - left.yaw_deg) * weight,
    pitch_deg: left.pitch_deg + (right.pitch_deg - left.pitch_deg) * weight,
    roll_deg: left.roll_deg + (right.roll_deg - left.roll_deg) * weight,
  };
}

function presentFocus(key: CompiledSecondsDepthOfFieldKeyframe) {
  const focus: ResolvedDepthOfFieldFocus =
    key.focus?.kind === "scene_point" && key.focus_position
      ? {
          kind: "scene_point",
          scene_point_id: key.focus.scene_point_id,
          position: key.focus_position,
        }
      : { kind: "center_weighted_9" };
  return {
    id: key.id,
    focus,
    bokeh_scale: key.bokeh_scale ?? 6,
    focus_range_scale: key.focus_range_scale ?? 0.25,
  };
}

export function createProjectTimeline(trajectory: CompiledTrajectory | null) {
  const clock = getProjectClock(trajectory);
  const cameraFrameAt = (
    seconds: number,
    touchRoute?: TouchCameraRouteProgress,
  ) => {
    const frame = clock.frameAt(seconds);
    if (
      frame.cameraProgress === null ||
      !touchRoute ||
      trajectory?.project_id !== touchRoute.projectId ||
      trajectory.revision !== touchRoute.revision
    )
      return frame;
    return {
      ...frame,
      pathPosition: touchRoute.progress,
      cameraProgress: touchRoute.progress,
    };
  };
  const aimTrack = trajectory?.timeline?.aim;
  const sampleAim =
    trajectory && aimTrack && aimTrack !== "legacy" && aimTrack.keys.length > 0
      ? createSecondsAimSampler(trajectory, aimTrack, clock)
      : undefined;
  const orientationTrack = trajectory?.timeline?.orientation;
  const dofTrack = trajectory?.timeline?.depth_of_field;
  const keyedOrientation =
    orientationTrack &&
    orientationTrack !== "legacy" &&
    orientationTrack.keys.length > 0;
  const orientationAt = (frame: ReturnType<typeof clock.frameAt>) => {
    if (!trajectory) return null;
    if (!orientationTrack || orientationTrack === "legacy") {
      return evaluateCameraOrientation(trajectory, frame.pathPosition);
    }
    return sampleSecondsTrack(
      orientationTrack.keys,
      frame.elapsed,
      trajectory.camera_track.default_orientation,
      ({ orientation }) => ({
        yaw_deg: orientation.yaw_deg ?? 0,
        pitch_deg: orientation.pitch_deg ?? 0,
        roll_deg: orientation.roll_deg ?? 0,
      }),
      blendOrientation,
    );
  };
  const depthOfFieldAt = (frame: ReturnType<typeof clock.frameAt>) => {
    if (dofTrack && dofTrack !== "legacy") {
      const key = sampleSecondsTrack(
        dofTrack.keys,
        frame.elapsed,
        null,
        (key) => key,
      );
      return key ? presentFocus(key) : null;
    }
    return trajectory
      ? evaluateDepthOfFieldKeyframe(trajectory, frame.pathPosition)
      : null;
  };
  const legacyPoseAt = (
    frame: ReturnType<typeof clock.frameAt>,
    orientation = orientationAt(frame),
  ) => {
    // Seconds Aim can rotate in place at the saved route's start.
    const progress = frame.cameraProgress ?? (sampleAim ? 0 : null);
    return trajectory?.position_segments.length &&
      progress !== null &&
      orientation
      ? evaluateTrajectoryCameraPose(trajectory, progress, {
          channelPathPosition: frame.pathPosition,
          aimBasis: sampleAim?.(frame.elapsed),
          orientation,
        })
      : null;
  };
  const positionTrack = trajectory?.timeline?.camera_position;
  const rotationTrack = trajectory?.timeline?.camera_orientation;
  const fovTrack = trajectory?.timeline?.camera_fov;
  const fovAt = (seconds: number) =>
    fovTrack
      ? sampleSecondsTrack(
          fovTrack.keys,
          seconds,
          50,
          (key) => key.fov_degrees,
          (a, b, weight) => a + (b - a) * weight,
          "linear",
        )
      : null;
  const nativeRotationAt = (seconds: number, position: Vector3) =>
    trajectory && rotationTrack
      ? sampleNativeOrientation(trajectory, rotationTrack, seconds, position)
      : null;
  const poseAt = (
    frame: ReturnType<typeof clock.frameAt>,
    orientation = orientationAt(frame),
  ) => {
    const legacy = legacyPoseAt(frame, orientation);
    const position =
      trajectory && positionTrack
        ? sampleNativePosition(trajectory, positionTrack, frame.elapsed)
        : legacy?.position;
    if (!position) return null;
    if (!positionTrack && !rotationTrack) return legacy;
    const quaternion =
      nativeRotationAt(frame.elapsed, position) ??
      legacy?.quaternion ??
      new Quaternion();
    return {
      position,
      quaternion,
      aimBasis: quaternion.clone(),
      up: new Vector3(0, 1, 0).applyQuaternion(quaternion),
    };
  };
  return {
    ...clock,
    fovAt,
    nativeRotationAt,
    poseAt: (seconds: number) => poseAt(clock.frameAt(seconds)),
    cameraAt(seconds: number, touchRoute?: TouchCameraRouteProgress) {
      const frame = cameraFrameAt(seconds, touchRoute);
      const orientation = orientationAt(frame);
      return {
        pose: poseAt(frame, orientation),
        // A legacy/static fallback is meaningful for a route pose, but without
        // translation only a keyed seconds track owns the camera's rotation.
        localOrientation:
          keyedOrientation && !rotationTrack ? orientation : null,
        fov: fovAt(frame.elapsed),
      };
    },
    depthOfFieldAt: (seconds: number, touchRoute?: TouchCameraRouteProgress) =>
      depthOfFieldAt(cameraFrameAt(seconds, touchRoute)),
    at(seconds: number) {
      const frame = clock.frameAt(seconds);
      const orientation = orientationAt(frame);
      return {
        ...frame,
        orientation,
        depthOfField: depthOfFieldAt(frame),
        legacySpeed: trajectory
          ? evaluateSpeed(trajectory, frame.pathPosition)
          : null,
        pose: poseAt(frame, orientation),
        fov: fovAt(frame.elapsed),
      };
    },
  };
}
