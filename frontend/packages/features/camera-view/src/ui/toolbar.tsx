"use client";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { hasProjectCameraView } from "@camera-path/trajectory-math";

import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { CameraModeToggle } from "./camera-mode-toggle";
export function CameraViewToolbar() {
  const { trajectory } = useDisplayedTrajectory();
  const viewport = useViewportServices();
  return (
    <CameraModeToggle
      trajectoryAvailable={hasProjectCameraView(trajectory)}
      onModeChange={viewport.closeMenu}
    />
  );
}
