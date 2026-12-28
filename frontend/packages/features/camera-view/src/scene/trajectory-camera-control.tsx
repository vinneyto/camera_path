"use client";
import { useTrajectoryCameraDrive } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import { applyCameraOrientation } from "@camera-path/trajectory-math/lib/apply-camera-orientation";
import { useFrame, useThree } from "@react-three/fiber";

import { activateTrajectoryCamera } from "@camera-path/feature-camera-view/lib/activate-trajectory-camera";
import { useLayoutEffect, useRef } from "react";
import { Quaternion, type PerspectiveCamera } from "three";

export function TrajectoryCameraControl() {
  const drive = useTrajectoryCameraDrive();
  const camera = useThree((state) => state.camera) as PerspectiveCamera;
  const basis = useRef(new Quaternion());
  const local = useRef(new Quaternion());

  useLayoutEffect(() => {
    basis.current.copy(camera.quaternion);
    return activateTrajectoryCamera(camera);
  }, [camera]);

  useFrame(() => {
    if (!drive.current) return;
    const { pose, localOrientation } = drive.current;
    if (pose) {
      camera.position.fromArray(pose.position);
      camera.quaternion.fromArray(pose.orientation);
      camera.up.fromArray(pose.up);
      // Retain the last path-aim basis, without applying the current local
      // yaw/pitch/roll twice when translation stops at the same playhead time.
      basis.current.copy(camera.quaternion);
      if (localOrientation) {
        applyCameraOrientation(local.current.identity(), localOrientation);
        basis.current.multiply(local.current.conjugate()).normalize();
      }
    } else if (localOrientation) {
      applyCameraOrientation(
        camera.quaternion.copy(basis.current),
        localOrientation,
      );
      camera.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
    } else {
      basis.current.copy(camera.quaternion);
      return;
    }
    camera.updateMatrixWorld();
  }, -1);

  return null;
}
