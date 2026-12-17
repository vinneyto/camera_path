"use client";
import {
  useDesktopCommentFrame,
  usePointFrame,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useUserSettings } from "@camera-path/store";
import { useFrame, useThree } from "@react-three/fiber";
import { useLayoutEffect, useState } from "react";
import { Vector3, type PerspectiveCamera } from "three";

import { applyCameraViewOffset } from "@camera-path/feature-camera-view/lib/apply-camera-view-offset";

interface CameraViewOffsetProps {
  bottomInset: number;
}

export function CameraViewOffset({ bottomInset }: CameraViewOffsetProps) {
  const camera = useThree((state) => state.camera);
  const width = useThree((state) => state.size.width);
  const height = useThree((state) => state.size.height);
  const invalidate = useThree((state) => state.invalidate);
  const frame = usePointFrame();
  const panel = useDesktopCommentFrame();
  const { alwaysReframeDesktopComments } = useUserSettings();
  const [position] = useState(() => new Vector3());
  const [desktopPosition] = useState(() => new Vector3());

  useLayoutEffect(() => {
    if (
      !("isPerspectiveCamera" in camera) ||
      camera.isPerspectiveCamera !== true
    )
      return;

    return () => (camera as PerspectiveCamera).clearViewOffset();
  }, [camera]);

  useLayoutEffect(() => {
    if (
      !frame &&
      !panel &&
      "isPerspectiveCamera" in camera &&
      camera.isPerspectiveCamera
    )
      applyCameraViewOffset(
        camera as PerspectiveCamera,
        width,
        height,
        bottomInset,
      );
    invalidate();
  }, [
    alwaysReframeDesktopComments,
    bottomInset,
    camera,
    frame,
    height,
    invalidate,
    panel,
    width,
  ]);

  // OrbitControls runs at -1; project the marker with that frame's updated camera.
  useFrame(({ camera: currentCamera, size: currentSize, gl }) => {
    if (
      (!frame && !panel) ||
      !("isPerspectiveCamera" in currentCamera) ||
      !currentCamera.isPerspectiveCamera
    )
      return;
    const rect = gl.domElement.getBoundingClientRect();
    const scaleY = rect.height > 0 ? currentSize.height / rect.height : 0;
    const scaleX = rect.width > 0 ? currentSize.width / rect.width : 0;
    applyCameraViewOffset(
      currentCamera as PerspectiveCamera,
      currentSize.width,
      currentSize.height,
      bottomInset,
      frame
        ? {
            position: position.fromArray(frame.position),
            top: (frame.top - rect.top) * scaleY,
            bottom: (frame.bottom - rect.top) * scaleY,
            markerHalfHeight: frame.markerHalfHeight * scaleY,
          }
        : undefined,
      !frame && panel
        ? {
            position: desktopPosition.fromArray(panel.position),
            side: panel.side,
            left: (panel.left - rect.left) * scaleX,
            right: (panel.right - rect.left) * scaleX,
            top: (panel.top - rect.top) * scaleY,
            bottom: (panel.bottom - rect.top) * scaleY,
            alwaysReframe: alwaysReframeDesktopComments,
            markerHalfWidth: panel.markerHalfExtent * scaleX,
            markerHalfHeight: panel.markerHalfExtent * scaleY,
          }
        : undefined,
    );
  }, -0.5);

  return null;
}
