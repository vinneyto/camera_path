"use client";
import { useEditorStore } from "./store-provider";

export function usePresentedMobilePoint() {
  return useEditorStore((state) =>
    state.camera.cameraMode === "orbit" ||
    state.mobilePointPresentedInCameraView
      ? state.mobilePointSelection
      : null,
  );
}
