"use client";
import { useEditorActions } from "@camera-path/actions";
import { useTrajectoryCameraDrive } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import { applyCameraOrientation } from "@camera-path/trajectory-math/lib/apply-camera-orientation";
import { useTouchCameraLook } from "@camera-path/store";
import { useFrame, useThree } from "@react-three/fiber";

import { activateTrajectoryCamera } from "@camera-path/feature-camera-view/lib/activate-trajectory-camera";
import { useLayoutEffect, useRef } from "react";
import { Euler, Quaternion, Vector3, type PerspectiveCamera } from "three";

export function TrajectoryCameraControl({
  sampleDesktopLook,
}: {
  sampleDesktopLook: (
    elapsed: number,
    authored: Quaternion,
    position: Vector3,
  ) => { orientation: Quaternion; position?: Vector3 } | null;
}) {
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
  const authoredPosition = useRef(new Vector3());
  const authoredQuaternion = useRef(new Quaternion());
  const authoredUp = useRef(new Vector3());
  const desktopCamera = useRef<PerspectiveCamera | null>(null);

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
    const sample = drive.current;
    const fov = sample?.fov ?? 50;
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
    const moving = sample?.moving;
    const localOrientation = sample?.localOrientation;
    // In a stationary or lens-only view, the authored pose can be held rather
    // than written every frame. Never feed last frame's look back into it.
    const restoreAuthored = desktopCamera.current === camera;
    desktopCamera.current = null;
    if (restoreAuthored) {
      camera.position.copy(authoredPosition.current);
      camera.quaternion.copy(authoredQuaternion.current);
      camera.up.copy(authoredUp.current);
    }
    const nativeRotation = sample?.nativeRotationAt?.(camera.position);
    if (moving) {
      const { pose, aimBasis } = moving;
      camera.position.fromArray(pose.position);
      camera.quaternion.fromArray(pose.orientation);
      camera.up.fromArray(pose.up);
      basis.current.copy(aimBasis);
    } else if (nativeRotation) {
      camera.quaternion.copy(nativeRotation);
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
    }
    const visual =
      sample &&
      sampleDesktopLook(sample.elapsed, camera.quaternion, camera.position);
    if (visual) {
      desktopCamera.current = camera;
      authoredPosition.current.copy(camera.position);
      authoredQuaternion.current.copy(camera.quaternion);
      authoredUp.current.copy(camera.up);
      if (visual.position) camera.position.copy(visual.position);
      camera.quaternion.copy(visual.orientation);
      camera.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
    } else if (
      !restoreAuthored &&
      !moving &&
      !nativeRotation &&
      !localOrientation &&
      saved?.camera !== camera
    ) {
      return;
    }
    camera.updateMatrixWorld();
  }, -1);

  return null;
}
