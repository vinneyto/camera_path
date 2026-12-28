"use client";
import { useTrajectoryCameraDrive } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import { applyCameraOrientation } from "@camera-path/trajectory-math/lib/apply-camera-orientation";
import { useFrame, useThree } from "@react-three/fiber";

import { activateTrajectoryCamera } from "@camera-path/feature-camera-view/lib/activate-trajectory-camera";
import { useLayoutEffect, useRef } from "react";
import { Quaternion, type PerspectiveCamera } from "three";

export function TrajectoryCameraControl() {
  const { drive, basisScope } = useTrajectoryCameraDrive();
  const camera = useThree((state) => state.camera) as PerspectiveCamera;
  const basis = useRef(new Quaternion());
  const manualBasis = useRef(new Quaternion());

  useLayoutEffect(() => {
    manualBasis.current.copy(camera.quaternion);
    return activateTrajectoryCamera(camera);
  }, [camera]);
  useLayoutEffect(() => {
    basis.current.copy(manualBasis.current);
  }, [basisScope, camera]);

  useFrame(() => {
    if (!drive.current) return;
    const { moving, localOrientation } = drive.current;
    if (moving) {
      const { pose, aimBasis } = moving;
      camera.position.fromArray(pose.position);
      camera.quaternion.fromArray(pose.orientation);
      camera.up.fromArray(pose.up);
      basis.current.copy(aimBasis);
    } else if (localOrientation) {
      applyCameraOrientation(
        camera.quaternion.copy(basis.current),
        localOrientation,
      );
      camera.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
    } else {
      return;
    }
    camera.updateMatrixWorld();
  }, -1);

  return null;
}
