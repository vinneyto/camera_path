"use client";
import { useEditorActions } from "@camera-path/actions";
import { useTrajectoryCameraDrive } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import { applyCameraOrientation } from "@camera-path/trajectory-math/lib/apply-camera-orientation";
import { useTouchCameraLook } from "@camera-path/store";
import { useFrame, useThree } from "@react-three/fiber";

import { activateTrajectoryCamera } from "@camera-path/feature-camera-view/lib/activate-trajectory-camera";
import { useLayoutEffect, useRef } from "react";
import { Euler, Quaternion, type PerspectiveCamera, type Vector3 } from "three";

export function TrajectoryCameraControl() {
  const { drive, basisScope } = useTrajectoryCameraDrive();
  const camera = useThree((state) => state.camera) as PerspectiveCamera;
  const look = useTouchCameraLook();
  const lookEntry = look?.entry;
  const { setTouchCameraLookOrigin } = useEditorActions();
  const entryPose = useRef<{
    camera: PerspectiveCamera;
    position: Vector3;
    quaternion: Quaternion;
    up: Vector3;
  } | null>(null);
  const lookOrigin = useRef(new Euler(0, 0, 0, "YXZ"));
  const lookRotation = useRef(new Euler(0, 0, 0, "YXZ"));
  const basis = useRef(new Quaternion());
  const manualBasis = useRef(new Quaternion());

  useLayoutEffect(() => {
    manualBasis.current.copy(camera.quaternion);
    return activateTrajectoryCamera(camera);
  }, [camera]);
  useLayoutEffect(() => {
    basis.current.copy(manualBasis.current);
  }, [basisScope, camera]);

  useLayoutEffect(() => {
    if (!lookEntry) return;
    const saved = entryPose.current;
    const pose =
      saved?.camera === camera
        ? saved
        : {
            camera,
            position: camera.position.clone(),
            quaternion: camera.quaternion.clone(),
            up: camera.up.clone(),
          };
    entryPose.current = pose;
    lookOrigin.current.setFromQuaternion(pose.quaternion);
    setTouchCameraLookOrigin(lookEntry, lookOrigin.current.x);
  }, [lookEntry, camera, setTouchCameraLookOrigin]);

  useFrame(() => {
    const fov = drive.current?.fov ?? 50;
    if (Math.abs(camera.fov - fov) > 1e-7) {
      const halfAngle = (fov * Math.PI) / 360;
      camera.setFocalLength(camera.getFilmHeight() / (2 * Math.tan(halfAngle)));
    }
    if (look) {
      const origin = lookOrigin.current;
      camera.quaternion.setFromEuler(
        lookRotation.current.set(
          origin.x + look.pitch,
          origin.y + look.yaw,
          origin.z,
          "YXZ",
        ),
      );
      camera.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
      camera.updateMatrixWorld();
      return;
    }

    const saved = entryPose.current;
    entryPose.current = null;
    const moving = drive.current?.moving;
    const localOrientation = drive.current?.localOrientation;
    if (moving) {
      const { pose, aimBasis } = moving;
      camera.position.fromArray(pose.position);
      camera.quaternion.fromArray(pose.orientation);
      camera.up.fromArray(pose.up);
      basis.current.copy(aimBasis);
    } else if (drive.current?.nativeRotation) {
      camera.quaternion.copy(drive.current.nativeRotation);
      camera.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
    } else if (localOrientation) {
      applyCameraOrientation(
        camera.quaternion.copy(basis.current),
        localOrientation,
      );
      camera.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
    } else if (saved?.camera === camera) {
      // The route can disappear while Camera View stays active. Without an
      // authored driver, retire the manual quaternion by restoring its entry pose.
      camera.position.copy(saved.position);
      camera.quaternion.copy(saved.quaternion);
      camera.up.copy(saved.up);
    } else {
      return;
    }
    camera.updateMatrixWorld();
  }, -1);

  return null;
}
