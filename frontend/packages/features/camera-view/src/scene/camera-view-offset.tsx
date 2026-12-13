"use client";
import { usePointFrame } from "@camera-path/scene-runtime/viewport/viewport-provider";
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
  const [position] = useState(() => new Vector3());

  useLayoutEffect(() => {
    if (
      !("isPerspectiveCamera" in camera) ||
      camera.isPerspectiveCamera !== true
    )
      return;

    return () => (camera as PerspectiveCamera).clearViewOffset();
  }, [camera]);

  useLayoutEffect(() => {
    if (!frame && "isPerspectiveCamera" in camera && camera.isPerspectiveCamera)
      applyCameraViewOffset(
        camera as PerspectiveCamera,
        width,
        height,
        bottomInset,
      );
    invalidate();
  }, [bottomInset, camera, frame, height, invalidate, width]);

  // OrbitControls runs at -1; project the marker with that frame's updated camera.
  useFrame(({ camera: currentCamera, size: currentSize, gl }) => {
    if (
      !frame ||
      !("isPerspectiveCamera" in currentCamera) ||
      !currentCamera.isPerspectiveCamera
    )
      return;
    const rect = gl.domElement.getBoundingClientRect();
    const scale = rect.height > 0 ? currentSize.height / rect.height : 0;
    applyCameraViewOffset(
      currentCamera as PerspectiveCamera,
      currentSize.width,
      currentSize.height,
      bottomInset,
      {
        position: position.fromArray(frame.position),
        top: (frame.top - rect.top) * scale,
        bottom: (frame.bottom - rect.top) * scale,
        markerHalfHeight: frame.markerHalfHeight * scale,
      },
    );
  }, -0.5);

  return null;
}
