"use client";
import { useDisplayedTrajectory } from "@camera-path/api/resources";

import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { CameraModeToggle } from "./camera-mode-toggle";
export function CameraViewToolbar() {
  const { trajectory } = useDisplayedTrajectory();
  const viewport = useViewportServices();
  return (
    <CameraModeToggle
      trajectoryAvailable={Boolean(trajectory?.position_segments.length)}
      onModeChange={viewport.closeMenu}
    />
  );
}
