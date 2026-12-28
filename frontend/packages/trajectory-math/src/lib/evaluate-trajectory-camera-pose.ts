import { Matrix4, Quaternion, Vector3 } from "three";

import { evaluateAim } from "@camera-path/trajectory-math/lib/evaluate-aim";
import { evaluateCameraOrientation } from "@camera-path/trajectory-math/lib/evaluate-camera-orientation";
import { locateOnPath } from "@camera-path/trajectory-math/lib/locate-on-path";
import type { CameraOrientation } from "@camera-path/types/project";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { applyCameraOrientation } from "./apply-camera-orientation";

export interface TrajectoryCameraPose {
  position: Vector3;
  /** Path/aim rotation before either source of local yaw, pitch and roll. */
  aimBasis: Quaternion;
  quaternion: Quaternion;
  up: Vector3;
}

export function evaluateTrajectoryCameraPose(
  trajectory: CompiledTrajectory,
  pathPosition: number,
  {
    channelPathPosition = pathPosition,
    orientation = evaluateCameraOrientation(trajectory, channelPathPosition),
  }: {
    channelPathPosition?: number;
    orientation?: CameraOrientation;
  } = {},
): TrajectoryCameraPose {
  const sample = locateOnPath(trajectory, pathPosition);
  const direction = evaluateAim(trajectory, channelPathPosition, pathPosition);
  if (direction.lengthSq() === 0) direction.copy(sample.tangent);
  if (direction.lengthSq() === 0) direction.set(0, 0, -1);
  direction.normalize();

  const baseUp = new Vector3(...trajectory.camera_track.world_up);
  if (baseUp.lengthSq() === 0) baseUp.set(0, 1, 0);
  baseUp.normalize();
  if (Math.abs(baseUp.dot(direction)) > 0.999) {
    baseUp.set(1, 0, 0);
    if (Math.abs(baseUp.dot(direction)) > 0.999) baseUp.set(0, 0, 1);
  }

  const rotation = new Matrix4().lookAt(
    sample.position,
    sample.position.clone().add(direction),
    baseUp,
  );

  const aimBasis = new Quaternion().setFromRotationMatrix(rotation);
  const quaternion = applyCameraOrientation(aimBasis.clone(), orientation);

  return {
    position: sample.position,
    aimBasis,
    quaternion,
    up: new Vector3(0, 1, 0).applyQuaternion(quaternion),
  };
}
