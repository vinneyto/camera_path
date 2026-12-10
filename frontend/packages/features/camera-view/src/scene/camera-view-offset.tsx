"use client";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { useMobilePointSelection } from "@camera-path/store";
import { useViewportPointSheet } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useFrame, useThree } from "@react-three/fiber";
import { useLayoutEffect } from "react";
import type { PerspectiveCamera } from "three";

import { applyCameraViewOffset } from "@camera-path/feature-camera-view/lib/apply-camera-view-offset";
import { getPointViewClearance } from "../lib/get-point-view-clearance";

interface CameraViewOffsetProps {
  bottomInset: number;
}

export function CameraViewOffset({ bottomInset }: CameraViewOffsetProps) {
  const camera = useThree((state) => state.camera);
  const height = useThree((state) => state.size.height);
  const width = useThree((state) => state.size.width);
  const canvas = useThree((state) => state.gl.domElement);
  const selection = useMobilePointSelection();
  const pinId = selection?.kind === "comment" ? selection.id : null;
  const pins = useCommentPins(pinId !== null).data;
  const position =
    selection?.kind === "surface"
      ? selection.hit.position
      : pins?.status === 200 && pinId !== null
        ? pins.data.find((pin) => pin.id === pinId)?.position
        : undefined;
  const sheetTop = useViewportPointSheet()?.top;

  useLayoutEffect(() => {
    if (
      !("isPerspectiveCamera" in camera) ||
      camera.isPerspectiveCamera !== true
    )
      return;

    const perspectiveCamera = camera as PerspectiveCamera;
    applyCameraViewOffset(perspectiveCamera, width, height, bottomInset);
    return () => perspectiveCamera.clearViewOffset();
  }, [bottomInset, camera, height, width, position, sheetTop]);

  useFrame(() => {
    if (
      !position ||
      sheetTop == null ||
      !("isPerspectiveCamera" in camera) ||
      camera.isPerspectiveCamera !== true
    )
      return;

    const perspectiveCamera = camera as PerspectiveCamera;
    const clearance = getPointViewClearance(
      perspectiveCamera,
      position,
      height,
      bottomInset,
      sheetTop - canvas.getBoundingClientRect().top,
    );
    const timelineShift = Math.min(Math.max(0, bottomInset), height) / 2;
    const currentShift = perspectiveCamera.view?.enabled
      ? perspectiveCamera.view.offsetY
      : 0;
    if (Math.abs(currentShift - timelineShift - clearance) >= 0.25)
      applyCameraViewOffset(
        perspectiveCamera,
        width,
        height,
        bottomInset,
        clearance,
      );
  });

  return null;
}
